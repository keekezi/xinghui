"""使用测试数据库与模拟网络验证任务/账务闭环，不进行真实付费调用。"""
import base64
import io
import tempfile
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from decimal import Decimal
from pathlib import Path
from unittest.mock import patch

import requests
from django.conf import settings
from django.contrib.auth import get_user_model
from django.db import DatabaseError, close_old_connections, connection
from django.test import TransactionTestCase, override_settings
from django.utils import timezone
from PIL import Image

from . import billing, worker
from .models import Asset, Attempt, CreditLedger, Job, Project, ProviderSetting, Reservation, Tenant
from .provider import ImageProvider, ImageResult, ProviderError, atomic_write, validate_image
from .tests_provider import FakeResponse, FakeSession, png_bytes


class WorkerFixture:
    def setUp(self):
        super().setUp()
        runtime = Path(__file__).resolve().parent.parent / "runtime"
        runtime.mkdir(exist_ok=True)
        self.temporary = tempfile.TemporaryDirectory(prefix="worker-tests-", dir=runtime)
        self.root = Path(self.temporary.name) / "private"
        self.root.mkdir()
        self.configuration = override_settings(
            PRIVATE_STORAGE_ROOT=self.root, MEDIA_ROOT=self.root,
            IMAGE_API_BASE_URL="https://api.example.invalid/v1",
            IMAGE_API_KEY="isolated-worker-test-key", IMAGE_MODEL="gpt-image-2.5",
            IMAGE_ALLOWED_DOWNLOAD_HOSTS=["images.example.invalid"],
            IMAGE_REQUEST_TIMEOUT=10, IMAGE_UNKNOWN_TIMEOUT=7200,
            IMAGE_MAX_BYTES=1024 * 1024, IMAGE_MAX_PIXELS=100000,
            IMAGE_DAILY_CALL_LIMIT=100,
        )
        self.configuration.enable()
        self.user = get_user_model().objects.create(username="worker-test@example.invalid")
        self.tenant = Tenant.objects.create(name="测试影楼", owner=self.user)
        self.project = Project.objects.create(tenant=self.tenant, name="测试项目", created_by=self.user)
        (self.root / "input.png").write_bytes(png_bytes((100, 120), (35, 90, 140)))
        self.asset = Asset.objects.create(
            tenant=self.tenant, project=self.project, uploaded_by=self.user,
            original="input.png", working="input.png", filename="原片.png",
            mime_type="image/png", width=100, height=120, byte_size=(self.root / "input.png").stat().st_size,
            sha256="test",
        )
        ProviderSetting.objects.update_or_create(pk=1, defaults={
            "default_api_cost_cents": Decimal("50"), "image_size": "1024x1536",
            "image_quality": "high", "cost_version": 3})
        billing.grant_credits(self.tenant, 100, kind="trial", event_key="fixture-trial")

    def tearDown(self):
        self.configuration.disable()
        self.temporary.cleanup()
        super().tearDown()

    def job(self, **kwargs):
        values = {
            "tenant": self.tenant, "project": self.project, "asset": self.asset,
            "created_by": self.user, "credits": 5, "prompt": "保留人物身份、五官与自然皮肤，仅轻度修饰",
            "category": "maternity", "tier": "standard", "style_key": "natural",
            "idempotency_key": str(uuid.uuid4()), "recipe_snapshot": {},
        }
        values.update(kwargs)
        job = Job.objects.create(**values)
        billing.reserve_job(job)
        return job

    def response(self, color=(220, 35, 45), *, cost=None, size=(32,48)):
        payload = {"data": [{"b64_json": base64.b64encode(png_bytes(size, color)).decode()}],
                   "usage": {"input_tokens": 11, "output_tokens": 22}}
        if cost is not None:
            payload.update(actual_cost_cents=str(cost), cost_currency="CNY")
        return FakeResponse(payload, headers={"x-request-id": "worker-request-123"})

    def wallet(self):
        return billing.ensure_wallet(self.tenant)

    def stale(self, job):
        Job.objects.filter(pk=job.pk).update(lease_expires_at=timezone.now() - timedelta(seconds=1))


class WorkerTests(WorkerFixture, TransactionTestCase):
    # Worker boundaries close old connections; keep the real autocommit lifecycle
    # instead of TestCase's outer atomic block (which PostgreSQL must close).
    def test_publish_checks_actual_remaining_space_before_settlement(self):
        job=self.job()
        Tenant.objects.filter(pk=self.tenant.pk).update(storage_limit_mb=0)
        with patch("studio.provider.requests.Session",return_value=FakeSession(self.response())):
            worker.process_once()
        job.refresh_from_db()
        self.assertEqual((job.status,job.error_code),("failed","storage_limit"))
        self.assertFalse(job.output)
        self.assertEqual(self.wallet().consumed,0)
        self.assertEqual(Reservation.objects.get(job=job).status,"released")

    def test_success_persists_output_and_settles_once(self):
        job = self.job()
        session = FakeSession(self.response(cost="37.125"))
        with patch("studio.provider.requests.Session", return_value=session):
            self.assertTrue(worker.process_once())
            self.assertFalse(worker.process_once())
        job.refresh_from_db()
        attempt = job.current_attempt
        wallet = self.wallet()
        self.assertEqual(job.status, "succeeded")
        self.assertEqual((wallet.available, wallet.reserved, wallet.consumed), (95, 0, 5))
        self.assertEqual(Reservation.objects.get(job=job).status, "settled")
        self.assertTrue(Path(job.output.path).is_file())
        self.assertEqual(job.output_bytes, Path(job.output.path).stat().st_size + Path(job.output_thumbnail.path).stat().st_size)
        self.assertEqual((job.output_width, job.output_height), (32, 48))
        self.assertEqual(attempt.provider_request_id, "worker-request-123")
        self.assertEqual(attempt.cost_version, 3)
        self.assertEqual(attempt.actual_cost_cents, Decimal("37.125"))
        self.assertEqual(attempt.cost_source, "provider")
        self.assertEqual(len(session.calls), 1)
        ledger_count = CreditLedger.objects.count()
        worker.recover_stale_jobs()
        self.assertEqual(CreditLedger.objects.count(), ledger_count)

    def test_queued_recipe_size_quality_stay_frozen_and_attempt_cost_is_new(self):
        job = self.job(recipe_snapshot={"size": "1024x1024", "quality": "medium"})
        ProviderSetting.objects.filter(pk=1).update(
            image_size="1536x1024", image_quality="high", default_api_cost_cents=72, cost_version=8)
        session = FakeSession(self.response())
        with patch("studio.provider.requests.Session", return_value=session):
            worker.process_once()
        job.refresh_from_db()
        form = session.calls[0][1]["data"]
        self.assertEqual((form["size"], form["quality"]), ("1024x1024", "medium"))
        self.assertEqual(job.current_attempt.estimated_cost_cents, Decimal("72"))
        self.assertEqual(job.current_attempt.cost_version, 8)
        ProviderSetting.objects.filter(pk=1).update(default_api_cost_cents=999)
        job.current_attempt.refresh_from_db()
        self.assertEqual(job.current_attempt.estimated_cost_cents, Decimal("72"))

    def test_explicit_rejection_releases_credit(self):
        job = self.job()
        session = FakeSession(FakeResponse(status=401, body=b"never expose this body"))
        with patch("studio.provider.requests.Session", return_value=session):
            worker.process_once()
        job.refresh_from_db()
        self.assertEqual(job.status, "failed")
        self.assertFalse(job.output)
        self.assertEqual(self.wallet().available, 100)
        self.assertEqual(self.wallet().reserved, 0)
        self.assertEqual(job.current_attempt.status, "failed")
        self.assertIsNotNone(job.current_attempt.dispatched_at)
        self.assertNotIn("never expose", job.error_message)

    def test_timeout_is_unknown_and_never_reposts(self):
        job = self.job()
        session = FakeSession(error=requests.ReadTimeout("isolated-worker-test-key"))
        with patch("studio.provider.requests.Session", return_value=session):
            worker.process_once()
            job.refresh_from_db()
            deadline = job.unknown_deadline
            self.assertEqual(job.status, "unknown")
            self.assertEqual(self.wallet().reserved, 5)
            self.stale(job)
            stats = worker.recover_stale_jobs()
            self.assertEqual(stats["unknown"], 1)
            self.assertFalse(worker.process_once())
        job.refresh_from_db()
        self.assertEqual(job.unknown_deadline, deadline)
        self.assertEqual(len(session.calls), 1)
        self.assertNotIn("isolated-worker-test-key", job.error_message)

    def test_unknown_expiry_releases_once_and_keeps_uncertain_cost(self):
        job = self.job()
        session = FakeSession(error=requests.ReadTimeout())
        with patch("studio.provider.requests.Session", return_value=session):
            worker.process_once()
            Job.objects.filter(pk=job.pk).update(unknown_deadline=timezone.now() - timedelta(seconds=1))
            stats = worker.recover_stale_jobs()
            worker.recover_stale_jobs()
            self.assertFalse(worker.process_once())
        job.refresh_from_db()
        self.assertEqual(stats["expired"], 1)
        self.assertEqual(job.status, "failed")
        self.assertEqual(job.error_code, "unknown_expired")
        self.assertEqual((self.wallet().available, self.wallet().reserved), (100, 0))
        self.assertEqual(job.current_attempt.status, "unknown")
        self.assertIsNone(job.current_attempt.actual_cost_cents)
        self.assertEqual(job.current_attempt.cost_source, "unknown")
        self.assertEqual(len(session.calls), 1)

    def test_failure_after_response_recovers_checkpoint_without_post(self):
        job = self.job()
        session = FakeSession(self.response())
        with patch("studio.provider.requests.Session", return_value=session):
            with patch("studio.worker.billing.settle_job", side_effect=RuntimeError("simulated commit boundary")):
                worker.process_once()
            job.refresh_from_db()
            self.assertEqual(job.status, "unknown")
            self.assertFalse(job.output)
            self.assertEqual(self.wallet().reserved, 5)
            self.assertTrue((self.root / job.current_attempt.checkpoint_path).exists())
            self.stale(job)
            stats = worker.recover_stale_jobs()
        job.refresh_from_db()
        self.assertEqual(stats["recovered"], 1)
        self.assertEqual(job.status, "succeeded")
        self.assertEqual(len(session.calls), 1)
        self.assertEqual(self.wallet().consumed, 5)

    def test_expiry_retains_original_gateway_failure(self):
        job = self.job()
        session = FakeSession(FakeResponse(status=500))
        with patch("studio.provider.requests.Session", return_value=session):
            worker.process_once()
            job.refresh_from_db()
            self.assertEqual(job.current_attempt.error_code, "provider_status_unknown")
            with patch("studio.worker.timezone.now", return_value=job.unknown_deadline + timedelta(seconds=1)):
                stats = worker.recover_stale_jobs()
                worker.recover_stale_jobs()
        job.refresh_from_db()
        self.assertEqual(stats["expired"], 1)
        self.assertEqual(job.error_code, "unknown_expired")
        self.assertEqual(job.current_attempt.error_code, "provider_status_unknown")
        self.assertEqual(job.current_attempt.http_status, 500)
        self.assertIn("HTTP 500", job.error_message)
        self.assertIn("重新提交", job.error_message)
        self.assertEqual((self.wallet().available, self.wallet().reserved, self.wallet().consumed), (100, 0, 0))
        self.assertEqual(len(session.calls), 1)

    def test_received_checkpoint_has_one_bounded_recovery_window_after_deadline(self):
        job = self.job()
        session = FakeSession(self.response())
        with patch("studio.provider.requests.Session", return_value=session):
            with patch("studio.worker.billing.settle_job", side_effect=RuntimeError("simulated commit boundary")):
                worker.process_once()
            job.refresh_from_db()
            receipt = job.current_attempt.response_received_at
            self.assertIsNotNone(receipt)
            original_deadline = receipt + timedelta(seconds=1)
            Job.objects.filter(pk=job.pk).update(unknown_deadline=original_deadline)
            self.stale(job)
            with patch("studio.worker.timezone.now", return_value=receipt + timedelta(seconds=2)):
                stats = worker.recover_stale_jobs()
                worker.recover_stale_jobs()
        job.refresh_from_db()
        self.assertEqual(stats["recovered"], 1)
        self.assertEqual(job.status, "succeeded")
        self.assertEqual(job.unknown_deadline, original_deadline)
        self.assertEqual(self.wallet().consumed, 5)
        self.assertEqual(len(session.calls), 1)
        self.assertEqual(CreditLedger.objects.filter(kind="settle").count(), 1)

    def test_saved_checkpoint_cannot_extend_recovery_past_fixed_window(self):
        job = self.job()
        session = FakeSession(self.response())
        with patch("studio.provider.requests.Session", return_value=session):
            with patch("studio.worker.billing.settle_job", side_effect=RuntimeError("simulated commit boundary")):
                worker.process_once()
            job.refresh_from_db()
            deadline = job.current_attempt.response_received_at + timedelta(seconds=1)
            checkpoint = self.root / job.current_attempt.checkpoint_path
            self.assertTrue(checkpoint.is_file())
            Job.objects.filter(pk=job.pk).update(unknown_deadline=deadline)
            with patch("studio.worker.timezone.now", return_value=deadline + timedelta(minutes=15)):
                stats = worker.recover_stale_jobs()
                worker.recover_stale_jobs()
        job.refresh_from_db()
        self.assertEqual(stats["expired"], 1)
        self.assertEqual(job.status, "failed")
        self.assertEqual(job.unknown_deadline, deadline)
        self.assertEqual((self.wallet().available, self.wallet().reserved, self.wallet().consumed), (100, 0, 0))
        self.assertEqual(len(session.calls), 1)
        self.assertFalse(checkpoint.is_file())

    def test_manifest_crash_retains_receipt_for_bounded_recovery(self):
        job = self.job()
        session = FakeSession(self.response())
        def fail_manifest(path, data):
            if path.name == "checkpoint.json":
                raise OSError("simulated manifest interruption")
            atomic_write(path, data)
        with patch("studio.provider.requests.Session", return_value=session):
            with patch("studio.provider.atomic_write", side_effect=fail_manifest):
                worker.process_once()
            job.refresh_from_db()
            receipt = job.current_attempt.response_received_at
            self.assertIsNotNone(receipt)
            deadline = receipt + timedelta(seconds=1)
            checkpoint = self.root / job.current_attempt.checkpoint_path
            self.assertFalse(checkpoint.exists())
            self.assertTrue((checkpoint.parent / "response-image.bin").is_file())
            Job.objects.filter(pk=job.pk).update(unknown_deadline=deadline)
            self.stale(job)
            with patch("studio.worker.timezone.now", return_value=deadline + timedelta(seconds=1)):
                self.assertEqual(worker.recover_stale_jobs()["recovered"], 1)
        job.refresh_from_db()
        self.assertEqual(job.status, "succeeded")
        self.assertEqual(self.wallet().consumed, 5)
        self.assertEqual(len(session.calls), 1)

    def test_prepared_crash_requeues_safely_before_any_call(self):
        job = self.job()
        self.assertEqual(worker._claim_next(), job.pk)
        job.refresh_from_db()
        first_attempt = job.current_attempt
        self.assertIsNone(first_attempt.dispatched_at)
        self.stale(job)
        stats = worker.recover_stale_jobs()
        self.assertEqual(stats["requeued"], 1)
        session = FakeSession(self.response())
        with patch("studio.provider.requests.Session", return_value=session):
            worker.process_once()
        first_attempt.refresh_from_db()
        job.refresh_from_db()
        self.assertEqual(first_attempt.status, "failed")
        self.assertIsNone(first_attempt.dispatched_at)
        self.assertEqual(job.status, "succeeded")
        self.assertEqual(job.attempts.count(), 2)
        self.assertEqual(len(session.calls), 1)
        self.assertEqual(self.wallet().consumed, 5)

    def test_released_job_late_response_cannot_recharge_or_publish(self):
        job = self.job()
        def cancel_after_send():
            job.refresh_from_db()
            billing.release_job(job, reason="test cancellation")
            Job.objects.filter(pk=job.pk).update(status="cancelled", cancelled_at=timezone.now())
        session = FakeSession(self.response(cost="25"), on_post=cancel_after_send)
        with patch("studio.provider.requests.Session", return_value=session):
            worker.process_once()
        job.refresh_from_db()
        self.assertEqual(job.status, "cancelled")
        self.assertFalse(job.output)
        self.assertEqual((self.wallet().available, self.wallet().reserved, self.wallet().consumed), (100, 0, 0))
        self.assertEqual(job.current_attempt.actual_cost_cents, Decimal("25"))
        self.assertEqual(job.current_attempt.error_code, "late_result_discarded")
        self.assertFalse((self.root / job.current_attempt.checkpoint_path).exists())

    def test_delete_during_dispatch_releases_and_cleans_late_result(self):
        job = self.job()
        def delete_after_send():
            Asset.objects.filter(pk=self.asset.pk).update(deleted_at=timezone.now())
            Job.objects.filter(pk=job.pk).update(deleted_at=timezone.now())
        session = FakeSession(self.response(), on_post=delete_after_send)
        with patch("studio.provider.requests.Session", return_value=session):
            worker.process_once()
        job.refresh_from_db()
        self.assertEqual(job.status, "cancelled")
        self.assertFalse(job.output)
        self.assertEqual(self.wallet().reserved, 0)
        self.assertEqual(self.wallet().consumed, 0)
        self.assertFalse((self.root / job.current_attempt.checkpoint_path).exists())

    def test_cancel_requested_after_dispatch_may_settle_valid_result(self):
        job = self.job()
        session = FakeSession(self.response(), on_post=lambda: Job.objects.filter(pk=job.pk).update(cancelled_at=timezone.now()))
        with patch("studio.provider.requests.Session", return_value=session):
            worker.process_once()
        job.refresh_from_db()
        self.assertEqual(job.status, "succeeded")
        self.assertIsNotNone(job.cancelled_at)
        self.assertEqual(self.wallet().consumed, 5)

    def test_invalid_input_fails_before_dispatch_and_releases(self):
        job = self.job()
        (self.root / "input.png").write_bytes(b"not a real photo")
        with patch("studio.provider.requests.Session") as factory:
            worker.process_once()
        job.refresh_from_db()
        factory.assert_not_called()
        self.assertEqual(job.status, "failed")
        self.assertIsNone(job.current_attempt.dispatched_at)
        self.assertEqual(self.wallet().available, 100)
        self.assertEqual(billing.finance_summary(self.tenant)["api_cost_cents"], Decimal("0"))

    def test_unknown_occupies_tenant_concurrency_slot(self):
        first, second = self.job(), self.job()
        session = FakeSession(error=requests.ReadTimeout())
        with patch("studio.provider.requests.Session", return_value=session):
            self.assertTrue(worker.process_once())
            self.assertFalse(worker.process_once())
        first.refresh_from_db()
        second.refresh_from_db()
        self.assertEqual((first.status, second.status), ("unknown", "queued"))
        self.assertEqual(len(session.calls), 1)

    @override_settings(IMAGE_DAILY_CALL_LIMIT=1)
    def test_daily_limit_checked_at_dispatch_across_tenants(self):
        first = self.job()
        other = Tenant.objects.create(name="其他影楼", owner=self.user)
        other_project = Project.objects.create(tenant=other, name="other", created_by=self.user)
        other_asset = Asset.objects.create(
            tenant=other, project=other_project, uploaded_by=self.user,
            original="input.png", working="input.png", filename="input.png", mime_type="image/png",
            sha256="test", width=100, height=120)
        billing.grant_credits(other, 30, kind="trial", event_key="other-trial")
        second = self.job(tenant=other, project=other_project, asset=other_asset)
        session = FakeSession(self.response())
        with patch("studio.provider.requests.Session", return_value=session):
            worker.process_once()
            worker.process_once()
        first.refresh_from_db()
        second.refresh_from_db()
        self.assertEqual(first.status, "succeeded")
        self.assertEqual(second.status, "failed")
        self.assertEqual(second.error_code, "daily_call_limit")
        self.assertIsNone(second.current_attempt.dispatched_at)
        self.assertEqual(billing.ensure_wallet(other).available, 30)
        self.assertEqual(len(session.calls), 1)

    def test_old_lease_cannot_publish_but_checkpoint_can_be_recovered(self):
        job = self.job()
        def replace_lease():
            job.refresh_from_db()
            Job.objects.filter(pk=job.pk).update(lease_token="new-owner-token")
            Attempt.objects.filter(pk=job.current_attempt_id).update(lease_token="new-owner-token")
        session = FakeSession(self.response(), on_post=replace_lease)
        with patch("studio.provider.requests.Session", return_value=session):
            worker.process_once()
            job.refresh_from_db()
            self.assertFalse(job.output)
            self.assertEqual(self.wallet().reserved, 5)
            self.stale(job)
            worker.recover_stale_jobs()
        job.refresh_from_db()
        self.assertEqual(job.status, "succeeded")
        self.assertEqual(self.wallet().consumed, 5)
        self.assertEqual(len(session.calls), 1)

    def test_region_composite_preserves_every_outside_pixel(self):
        job = self.job(options={"region": {"x": 0.25, "y": 0.25, "width": 0.5, "height": 0.5}})
        session = FakeSession(self.response(color=(43, 98, 148),size=(50,60)))
        with patch("studio.provider.requests.Session", return_value=session):
            worker.process_once()
        job.refresh_from_db()
        self.assertEqual(job.status, "succeeded")
        with Image.open(self.root / "input.png") as source, Image.open(job.output.path) as result:
            self.assertEqual(result.size, source.size)
            for rectangle in ((0, 0, 100, 30), (0, 90, 100, 120),
                              (0, 30, 25, 90), (75, 30, 100, 90)):
                self.assertEqual(source.crop(rectangle).tobytes(), result.crop(rectangle).tobytes())
            self.assertNotEqual(source.getpixel((50, 60)), result.getpixel((50, 60)))
        with Image.open((self.root / job.current_attempt.checkpoint_path).parent / "region-input.png") as cropped:
            self.assertEqual(cropped.size, (50, 60))
        self.assertFalse(job.recipe_snapshot["cloud_quality"]["fallback"])
        self.assertEqual(Reservation.objects.get(job=job).status,"settled")

    def test_cloud_bad_geometry_preserves_base_and_releases_credits(self):
        job=self.job(options={"region":{"x":.25,"y":.25,"width":.5,"height":.5}})
        fake=FakeSession(self.response(size=(60,32),cost=Decimal("2.5")))
        with patch("studio.provider.requests.Session",return_value=fake):
            worker.process_once()
            self.assertFalse(worker.process_once())
        job.refresh_from_db()
        self.assertEqual(job.error_code,"cloud_quality_fallback")
        self.assertEqual(job.review_status,"rework")
        self.assertEqual(job.recipe_snapshot["cloud_quality"]["reason"],"aspect")
        self.assertEqual(job.recipe_snapshot["quoted_credits"],5)
        self.assertEqual(job.credits,0)
        reservation=Reservation.objects.get(job=job)
        self.assertEqual((reservation.status,self.wallet().available,self.wallet().consumed),("released",100,0))
        self.assertEqual(job.current_attempt.actual_cost_cents,Decimal("2.5"))
        self.assertEqual(CreditLedger.objects.filter(reservation=reservation,kind="release").count(),1)
        self.assertFalse(CreditLedger.objects.filter(reservation=reservation,kind="settle").exists())
        with Image.open(job.output.path) as saved, Image.open(self.root/"input.png") as base:
            self.assertEqual(base.tobytes(),saved.tobytes())

    def test_invalid_region_and_unapproved_parent_never_send(self):
        for options in ({"region": {"x": -0.1, "y": 0, "width": 0.5, "height": 0.5}},
                        {"region": {"x": 0, "y": 0, "width": 0.001, "height": 0.001}}):
            job = self.job(options=options)
            with patch("studio.provider.requests.Session") as factory:
                worker.process_once()
            factory.assert_not_called()
            job.refresh_from_db()
            self.assertEqual(job.status, "failed")
        parent = self.job()
        Job.objects.filter(pk=parent.pk).update(status="succeeded", output="input.png", review_status="pending")
        child = self.job(parent_job=parent)
        with patch("studio.provider.requests.Session") as factory:
            worker.process_once()
        factory.assert_not_called()
        child.refresh_from_db()
        self.assertEqual(child.error_code, "parent_not_approved")

    def test_manual_cost_is_not_overwritten_by_provider(self):
        job = self.job()
        def set_manual_cost():
            job.refresh_from_db()
            Attempt.objects.filter(pk=job.current_attempt_id).update(
                actual_cost_cents=Decimal("88"), cost_source="manual")
        session = FakeSession(self.response(cost="12"), on_post=set_manual_cost)
        with patch("studio.provider.requests.Session", return_value=session):
            worker.process_once()
        job.refresh_from_db()
        self.assertEqual(job.current_attempt.actual_cost_cents, Decimal("88"))
        self.assertEqual(job.current_attempt.cost_source, "manual")

    def test_daily_maintenance_shared_marker_prevents_duplicate_run(self):
        from .management.commands.runworker import maintenance_if_due
        with patch("studio.management.commands.runworker.call_command") as command:
            self.assertTrue(maintenance_if_due())
            self.assertFalse(maintenance_if_due())
        self.assertEqual([invocation.args[0] for invocation in command.call_args_list],
                         ["purge_expired_assets", "purge_expired_uploads"])

    def test_worker_recovers_image_when_manifest_write_was_interrupted(self):
        job = self.job()
        session = FakeSession(self.response())
        def fail_manifest(path, data):
            if path.name == "checkpoint.json":
                raise OSError("simulated manifest interruption")
            atomic_write(path, data)
        with patch("studio.provider.requests.Session", return_value=session):
            with patch("studio.provider.atomic_write", side_effect=fail_manifest):
                worker.process_once()
            job.refresh_from_db()
            self.assertEqual(job.status, "unknown")
            checkpoint = self.root / job.current_attempt.checkpoint_path
            self.assertFalse(checkpoint.exists())
            self.assertTrue((checkpoint.parent / "response-image.bin").exists())
            self.stale(job)
            self.assertEqual(worker.recover_stale_jobs()["recovered"], 1)
        job.refresh_from_db()
        self.assertEqual(job.status, "succeeded")
        self.assertEqual(len(session.calls), 1)

    def test_lost_lease_cannot_overwrite_a_newly_published_file(self):
        job = self.job()
        session = FakeSession(self.response(color=(240, 10, 20)))
        assemble = worker._assemble_result
        competing_result = self.root / "competing-result.png"
        competing_result.write_bytes(png_bytes((32, 48), (10, 30, 240)))
        def complete_other_lease_then_write_old(job_arg, attempt, result, config, token):
            winner = "recovery-winner-token"
            Job.objects.filter(pk=job.pk).update(lease_token=winner)
            Attempt.objects.filter(pk=attempt.pk).update(lease_token=winner)
            winner_result = ImageResult(
                competing_result, validate_image(competing_result, config),
                {}, result.checkpoint_path)
            with patch("studio.worker._assemble_result", side_effect=assemble):
                self.assertTrue(worker._finalize(job.pk, attempt.pk, winner, winner_result, ImageProvider(config)))
            # 旧 worker 此时才完成文件写入；必须不能覆盖刚刚发布的文件。
            return assemble(job_arg, attempt, result, config, token)
        with patch("studio.provider.requests.Session", return_value=session), \
                patch("studio.worker._assemble_result", side_effect=complete_other_lease_then_write_old):
            worker.process_once()
        job.refresh_from_db()
        self.assertEqual(job.status, "succeeded")
        with Image.open(job.output.path) as result:
            self.assertEqual(result.getpixel((0, 0)), (10, 30, 240))
        self.assertEqual(self.wallet().consumed, 5)
        self.assertEqual(len(list(Path(job.output.path).parent.glob("final-*.png"))), 1)


class WorkerConcurrencyTests(WorkerFixture, TransactionTestCase):
    reset_sequences = True

    def test_external_post_runs_outside_database_transaction(self):
        job = self.job()
        observed = []
        session = FakeSession(self.response(), on_post=lambda: observed.append(connection.in_atomic_block))
        with patch("studio.provider.requests.Session", return_value=session):
            worker.process_once()
        job.refresh_from_db()
        self.assertEqual(job.status, "succeeded")
        self.assertEqual(observed, [False])

    @override_settings(IMAGE_DAILY_CALL_LIMIT=1)
    def test_global_dispatch_guard_serializes_two_tenants(self):
        first = self.job()
        other = Tenant.objects.create(name="第二影楼", owner=self.user)
        other_project = Project.objects.create(tenant=other, name="other", created_by=self.user)
        other_asset = Asset.objects.create(
            tenant=other, project=other_project, uploaded_by=self.user,
            original="input.png", working="input.png", filename="input.png",
            mime_type="image/png", sha256="test")
        billing.grant_credits(other, 30, kind="trial", event_key="parallel-other")
        second = self.job(tenant=other, project=other_project, asset=other_asset)
        self.assertEqual(worker._claim_next(), first.pk)
        self.assertEqual(worker._claim_next(), second.pk)
        first.refresh_from_db()
        second.refresh_from_db()
        barrier = threading.Barrier(2)
        def dispatch(job_id, attempt_id, token):
            close_old_connections()
            barrier.wait(timeout=5)
            try:
                worker._mark_dispatched(job_id, attempt_id, token)
                return "dispatched"
            except ProviderError as error:
                return error.code
            except DatabaseError:
                return "database_busy"
            finally:
                close_old_connections()
        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [pool.submit(dispatch, job.pk, job.current_attempt_id, job.lease_token)
                       for job in (first, second)]
            results = [future.result(timeout=10) for future in futures]
        self.assertEqual(results.count("dispatched"), 1)
        self.assertEqual(Attempt.objects.filter(dispatched_at__isnull=False).count(), 1)

