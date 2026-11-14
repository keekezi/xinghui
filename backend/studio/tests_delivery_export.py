import io
import tempfile
import zipfile
from pathlib import Path

from django.contrib.auth import get_user_model
from django.core.files.base import ContentFile
from django.test import TransactionTestCase
from PIL import Image, ImageChops

from .models import Asset, Attempt, Batch, Job, Project, Tenant, TenantMember


class DeliveryTests(TransactionTestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.enterContext(self.settings(MEDIA_ROOT=root.name, PRIVATE_STORAGE_ROOT=Path(root.name), RUNTIME_DIR=Path(root.name)))
        user = get_user_model().objects.create_user("delivery")
        tenant = Tenant.objects.create(name="试片影楼", owner=user)
        TenantMember.objects.create(user=user, tenant=tenant, role="owner")
        project = Project.objects.create(name="测试项目", tenant=tenant, created_by=user)
        asset = Asset.objects.create(tenant=tenant, project=project, uploaded_by=user, filename="照片.png",
                                   byte_size=0, width=1440, height=720)
        self.job = Job.objects.create(asset=asset, project=project, tenant=tenant, created_by=user,
               idempotency_key="delivery-1", credits=0, status="succeeded", review_status="approved",
               output_width=1440, output_height=720)
        picture = io.BytesIO()
        Image.new("RGB", (1440, 720), "white").save(picture, "PNG")
        self.original = picture.getvalue()
        self.job.output.save("portrait.png", ContentFile(self.original))
        self.client.force_login(user)

    def export(self, **kwargs):
        return self.client.post("/api/export", {"job_ids":[str(self.job.pk)], **kwargs}, content_type="application/json")

    def test_old_expired_error_explains_upstream_failure_without_changing_job(self):
        job = self.job
        job.status, job.error_code = "failed", "unknown_expired"
        job.error_message = "模型结果超过核对期限，积分已释放"
        job.current_attempt = Attempt.objects.create(job=job, sequence=1,
            http_status=500, status="unknown", provider_request_id="private-request-reference")
        job.save()
        response = self.client.get(f"/api/jobs/{job.pk}?history=1")
        self.assertEqual(response.status_code, 200)
        reason = response.json()["job"]["failure_reason"]
        self.assertIn("HTTP 500", reason)
        self.assertIn("未收到", reason)
        self.assertNotIn("private-request-reference", reason)
        job.refresh_from_db()
        self.assertEqual(job.error_message, "模型结果超过核对期限，积分已释放")

    def archive(self, **kwargs):
        result = self.export(**kwargs)
        self.assertEqual(result.status_code, 200)
        try:
            return zipfile.ZipFile(io.BytesIO(b"".join(result.streaming_content)))
        finally:
            result.close()

    def test_default_original_and_transcoded_sizes_and_watermark(self):
        with self.archive() as archive:
            self.assertEqual(archive.read(archive.namelist()[0]), self.original)
        specs = [{"format":"jpeg","edge":1080},{"format":"webp","edge":2048},{"format":"png","edge":0}]
        with self.archive(variants=specs, watermark=True) as archive:
            self.assertEqual(len(archive.namelist()), 3)
            for name in archive.namelist():
                with Image.open(io.BytesIO(archive.read(name))) as image:
                    self.assertEqual(image.format, name.split("-")[0].upper())
                    self.assertEqual(image.size, (1080,540) if image.format == "JPEG" else (1440,720))
                    self.assertEqual(image.getpixel((0,0)), (255,255,255))
                    self.assertIsNotNone(ImageChops.difference(image, Image.new("RGB", image.size,"white")).getbbox())
        with self.job.output.open() as source:
            self.assertEqual(source.read(), self.original)

    def test_invalid_and_unapproved_never_export(self):
        self.assertEqual(self.export(variants=[]).status_code,400)
        self.assertEqual(self.export(watermark="yes").status_code,400)
        self.assertEqual(self.export(variants=[{"format":"jpeg","edge":-1}]).status_code,400)
        self.job.review_status = "rework"
        self.job.save()
        self.assertEqual(self.export().status_code,403)

    def test_fallback_shows_base_and_never_exports_as_approved(self):
        self.job.error_code="cloud_quality_fallback"
        self.job.review_status="rework"
        self.job.error_message="选区结构偏移，已恢复处理底图；本次未扣积分。"
        self.job.recipe_snapshot={"cloud_quality":{"check":"cloud_region_v1","fallback":True,"reason":"structure"},
                                  "quoted_credits":5}
        self.job.save()
        url="/api/jobs/"+str(self.job.pk)
        detail=self.client.get(url).json()["job"]
        self.assertTrue(detail["cloud_quality"]["fallback"])
        self.assertIn("底图",detail["model_statement"])
        self.assertEqual(self.client.post(url+"/review",{"status":"approved"},content_type="application/json").status_code,409)
        self.assertEqual(self.export().status_code,403)
        # Even an imported external approval cannot turn the rejected render into a deliverable.
        Job.objects.filter(pk=self.job.pk).update(review_status="approved")
        self.assertEqual(self.export().status_code,403)

    def test_reviewer_history_records_version_and_notes(self):
        url = "/api/jobs/" + str(self.job.pk)
        for state,note in (("rework","检查边缘"),("approved","已核对")):
            response = self.client.post(url+"/review", {"status":state,"note":note}, content_type="application/json")
            self.assertEqual(response.status_code, 200)
        snapshot = self.client.get(url+"?history=1").json()
        self.assertEqual(snapshot["asset"]["id"], str(self.job.asset_id))
        self.assertEqual(snapshot["versions"][0]["id"], str(self.job.pk))
        self.assertEqual([r["note"] for r in snapshot["reviews"]], ["已核对", "检查边缘"])

    def test_continue_review_stays_in_project_and_skips_unavailable_results(self):
        first = self.job
        other = Project.objects.create(name="另一项目", tenant=first.tenant, created_by=first.created_by)
        for index, (project, status, output) in enumerate([
            (other, "succeeded", first.output.name),
            (first.project, "queued", ""),
            (first.project, "succeeded", ""),
            (first.project, "succeeded", first.output.name),
        ]):
            asset = Asset.objects.create(tenant=first.tenant, project=project,
                uploaded_by=first.created_by, filename=f"{index}.png", byte_size=10, width=100, height=100)
            candidate = Job.objects.create(tenant=first.tenant, project=project, asset=asset,
                created_by=first.created_by, idempotency_key=f"continue-{index}", credits=0,
                status=status, review_status="pending", output=output)
        def approve(job):
            response = self.client.post(f"/api/jobs/{job.pk}/review",
                {"status":"approved", "continue_review":True}, content_type="application/json")
            self.assertEqual(response.status_code, 200)
            return response.json()["next_review_id"]
        self.assertEqual(approve(first), str(candidate.pk))
        self.assertIsNone(approve(candidate))

    def test_mark_rework_then_approve_different_photo_skips_older_versions(self):
        first = self.job
        def version(asset, key):
            return Job.objects.create(tenant=first.tenant, project=first.project, asset=asset,
                created_by=first.created_by, idempotency_key=key, credits=0,
                status="succeeded", review_status="pending", output=first.output.name)

        first.review_status = "pending"
        first.save(update_fields=["review_status"])
        current = version(first.asset, "edited-again")
        other = Asset.objects.create(tenant=first.tenant, project=first.project, uploaded_by=first.created_by,
            filename="另一张.png", byte_size=10, width=100, height=100)
        previous = version(other, "second-initial")
        latest = version(other, "second-revised")
        for viewed, status, expected in [(current, "rework", str(latest.pk)), (latest, "approved", None)]:
            response = self.client.post(f"/api/jobs/{viewed.pk}/review",
                {"status":status, "continue_review":True, "note":"保留备注"}, content_type="application/json")
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json()["next_review_id"], expected)
            viewed.refresh_from_db()
            self.assertEqual((viewed.review_status, viewed.review_note), (status, "保留备注"))
        for untouched in [first, previous]:
            untouched.refresh_from_db()
            self.assertEqual(untouched.review_status, "pending")

        # Enter via a notification for an old version. After the second original,
        # its unreviewed sibling must remain untouched without pulling us back.
        current.review_status = latest.review_status = "pending"
        for pending in (current, latest):
            pending.save(update_fields=["review_status"])
        for viewed, status, handled, expected in [
            (first, "approved", [], str(latest.pk)),
            (latest, "rework", [str(first.asset_id)], None),
        ]:
            response = self.client.post(f"/api/jobs/{viewed.pk}/review",
                {"status":status, "continue_review":True, "reviewed_asset_ids":handled}, content_type="application/json")
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json()["next_review_id"], expected)
        current.refresh_from_db()
        self.assertEqual(current.review_status, "pending")

    def test_rework_continues_to_rendering_photo_in_same_batch(self):
        job = self.job
        job.batch = Batch.objects.create(tenant=job.tenant, project=job.project,
            created_by=job.created_by, max_credits=0)
        job.save(update_fields=["batch"])
        asset = Asset.objects.create(tenant=job.tenant, project=job.project, uploaded_by=job.created_by,
            filename="下一张.png", byte_size=10, width=100, height=100)
        next_job = Job.objects.create(tenant=job.tenant, project=job.project, asset=asset,
            created_by=job.created_by, batch=job.batch, idempotency_key="rendering", credits=0, status="processing")
        response = self.client.post(f"/api/jobs/{job.pk}/review",
            {"status":"rework", "continue_review":True}, content_type="application/json")
        self.assertEqual(response.json()["next_review_id"], str(next_job.pk))
        next_job.refresh_from_db()
        self.assertEqual((next_job.status, next_job.review_status), ("processing", "pending"))
