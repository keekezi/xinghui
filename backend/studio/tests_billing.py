import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from decimal import Decimal
from threading import Barrier
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from django.db import IntegrityError, close_old_connections, transaction
from django.db.models import Sum
from django.test import TestCase, TransactionTestCase
from django.utils import timezone

from .billing import (
    BillingError, activate_due_memberships, cancel_order, cancel_refund,
    confirm_order, confirm_refund, create_order, ensure_wallet, expire_credits,
    finance_summary, grant_credits, release_job, request_refund, reserve_job, settle_job,
)
from .models import (
    Allocation, Asset, Attempt, Batch, CreditLedger, CreditLot, Job,
    MembershipPeriod, Plan, Project, ProviderSetting, Refund, Reservation, Tenant, Wallet,
)


class BillingFactories:
    def setUp(self):
        super().setUp()
        User = get_user_model()
        self.user = User.objects.create(username=f"owner-{uuid.uuid4().hex}@example.test")
        self.admin = User.objects.create(username=f"staff-{uuid.uuid4().hex}@example.test", is_staff=True)
        self.tenant = Tenant.objects.create(name="账务测试影楼", owner=self.user, recharge_rate=Decimal("4"))
        self.project = Project.objects.create(tenant=self.tenant, name="授权样片", created_by=self.user)
        self.asset = Asset.objects.create(
            tenant=self.tenant, project=self.project, uploaded_by=self.user,
            original="tests/original.jpg", filename="sample.jpg", mime_type="image/jpeg",
            byte_size=100, width=100, height=100, sha256="a" * 64,
        )
        ensure_wallet(self.tenant)

    def job(self, credits=1, **overrides):
        values = dict(tenant=self.tenant, project=self.project, asset=self.asset, created_by=self.user,
                      credits=credits, idempotency_key=f"job:{uuid.uuid4().hex}")
        values.update(overrides)
        return Job.objects.create(**values)

    def free(self, credits=10, **overrides):
        values = dict(tenant=self.tenant, credits=credits, kind="trial", event_key=f"grant:{uuid.uuid4().hex}")
        values.update(overrides)
        return grant_credits(**values)

    def topup(self, amount=100, rate="4", tenant=None):
        tenant = tenant or self.tenant
        Tenant.objects.filter(pk=tenant.pk).update(recharge_rate=Decimal(rate))
        order = create_order(tenant, self.user, "topup", amount_cents=amount, idempotency_key=f"order:{uuid.uuid4().hex}")
        return confirm_order(order, self.admin, f"bank:{uuid.uuid4().hex}", amount)

    def plan(self, **overrides):
        values = dict(code=f"plan-{uuid.uuid4().hex[:8]}", name="30天测试会员", price_cents=19900,
                      credits=60, seats=2, concurrency=2, storage_mb=20480)
        values.update(overrides)
        return Plan.objects.create(**values)

    def membership(self, plan):
        order = create_order(self.tenant, self.user, "membership", plan_code=plan.code,
                             idempotency_key=f"member:{uuid.uuid4().hex}")
        return confirm_order(order, self.admin, f"bank:{uuid.uuid4().hex}", order.amount_cents)

    def assert_balanced(self, tenant=None):
        tenant = tenant or self.tenant
        wallet = Wallet.objects.get(tenant=tenant)
        lots = list(CreditLot.objects.filter(tenant=tenant))
        self.assertEqual(wallet.available, sum(lot.available for lot in lots))
        self.assertEqual(wallet.reserved, sum(lot.reserved + lot.refund_reserved for lot in lots))
        self.assertEqual(wallet.consumed, sum(lot.consumed for lot in lots))
        for lot in lots:
            self.assertEqual(lot.original_credits, lot.available + lot.reserved + lot.consumed + lot.refund_reserved + lot.refunded + lot.expired)
        entries = CreditLedger.objects.filter(tenant=tenant)
        totals = entries.aggregate(a=Sum("delta_available"), r=Sum("delta_reserved"), c=Sum("delta_consumed"), revenue=Sum("revenue_cents"))
        self.assertEqual((wallet.available, wallet.reserved, wallet.consumed), (totals["a"] or 0, totals["r"] or 0, totals["c"] or 0))
        self.assertEqual(sum(lot.recognized_revenue_cents for lot in lots), totals["revenue"] or 0)


class BillingTests(BillingFactories, TestCase):
    def test_grant_is_idempotent_and_rejects_changed_payload(self):
        lot = self.free(10, event_key="trial-once")
        self.assertEqual(self.free(10, event_key="trial-once").pk, lot.pk)
        with self.assertRaises(BillingError) as error:
            self.free(11, event_key="trial-once")
        self.assertEqual(error.exception.code, "IDEMPOTENCY_CONFLICT")
        self.assertEqual(CreditLot.objects.count(), 1)
        self.assertEqual(Wallet.objects.get(tenant=self.tenant).available, 10)
        self.assert_balanced()

    def test_credit_input_and_free_revenue_validation(self):
        for value in (True, -1, 0, 1.5):
            with self.subTest(value=value), self.assertRaises(BillingError):
                self.free(value)
        with self.assertRaises(BillingError):
            self.free(10, kind="compensation", paid_cents=100)
        with self.assertRaises(BillingError):
            self.free(10, kind="topup", paid_cents=100)
        self.assertEqual(CreditLot.objects.count(), 0)
        self.assert_balanced()

    def test_ledger_is_append_only_through_model_and_queryset(self):
        self.free()
        entry = CreditLedger.objects.get(kind="grant")
        entry.note = "修改历史"
        with self.assertRaises(ValidationError):
            entry.save()
        with self.assertRaises(ValidationError):
            CreditLedger.objects.filter(pk=entry.pk).update(note="修改历史")
        with self.assertRaises(ValidationError):
            entry.delete()
        with self.assertRaises(ValidationError):
            CreditLedger.objects.all().delete()
        with self.assertRaises(IntegrityError), transaction.atomic():
            CreditLedger(id=entry.pk, tenant=self.tenant, kind="grant", event_key="overwritten").save()
        self.assertEqual(CreditLedger.objects.get(pk=entry.pk).delta_available, 10)

    def test_order_freezes_rate_before_payment_and_replay(self):
        Tenant.objects.filter(pk=self.tenant.pk).update(recharge_rate=Decimal("3"))
        order = create_order(self.tenant, self.user, "topup", 100, idempotency_key="frozen-order")
        Tenant.objects.filter(pk=self.tenant.pk).update(recharge_rate=Decimal("100"))
        same = create_order(self.tenant, self.user, "topup", 100, idempotency_key="frozen-order")
        self.assertEqual(order.pk, same.pk)
        order = confirm_order(order, self.admin, "bank-frozen", 100)
        self.assertEqual(order.credits, 3)
        self.assertEqual(order.recharge_rate, Decimal("3"))
        self.assertEqual(Wallet.objects.get(tenant=self.tenant).available, 3)
        with self.assertRaises(BillingError):
            create_order(self.tenant, self.user, "topup", 200, idempotency_key="frozen-order")
        self.assert_balanced()

    def test_consumption_uses_historical_paid_basis_and_exact_rounding(self):
        order = self.topup(100, "3")
        Tenant.objects.filter(pk=self.tenant.pk).update(recharge_rate=Decimal("99"))
        values = []
        for _ in range(3):
            job = self.job()
            reserve_job(job)
            settle_job(job)
            job.refresh_from_db()
            values.append(job.recognized_revenue_cents)
        self.assertEqual(values, [33, 33, 34])
        lot = order.credit_lots.get()
        self.assertEqual(lot.recognized_revenue_cents, 100)
        summary = finance_summary(self.tenant)
        self.assertEqual(summary["cash_received_cents"], 100)
        self.assertEqual(summary["recognized_revenue_cents"], 100)
        self.assert_balanced()

    def test_trial_and_compensation_have_zero_consumption_revenue(self):
        self.free(1, expires_at=timezone.now() + timedelta(days=1))
        self.free(1, kind="compensation", expires_at=timezone.now() + timedelta(days=2))
        self.topup(100, "2")
        job = self.job(3)
        reserve_job(job)
        settle_job(job)
        self.assertEqual(job.recognized_revenue_cents, 50)
        self.assertEqual(Allocation.objects.filter(reservation__job=job).count(), 3)
        self.assert_balanced()

    def test_two_paid_batches_keep_different_original_rates(self):
        self.topup(100, "3")
        self.topup(200, "1")
        job = self.job(5)
        reserve_job(job)
        settle_job(job)
        self.assertEqual(job.recognized_revenue_cents, 300)
        self.assert_balanced()

    def test_insufficient_balance_rolls_back_entire_reservation(self):
        lot = self.free(5)
        with self.assertRaises(BillingError) as error:
            reserve_job(self.job(6))
        self.assertEqual(error.exception.code, "INSUFFICIENT_CREDITS")
        self.assertFalse(Reservation.objects.exists())
        self.assertFalse(Allocation.objects.exists())
        lot.refresh_from_db()
        self.assertEqual((lot.available, lot.reserved), (5, 0))
        self.assert_balanced()

    def test_reserve_settle_and_release_are_idempotent(self):
        self.free(20)
        job = self.job(5)
        reservation = reserve_job(job)
        self.assertEqual(reserve_job(job).pk, reservation.pk)
        settle_job(job)
        settle_job(job)
        self.assertEqual(release_job(job).status, "settled")
        another = self.job(7)
        reserve_job(another)
        release_job(another, "未派发取消")
        release_job(another, "重复请求")
        with self.assertRaises(BillingError) as error:
            settle_job(another)
        self.assertEqual(error.exception.code, "RESERVATION_CLOSED")
        with self.assertRaises(BillingError):
            reserve_job(another)
        wallet = Wallet.objects.get(tenant=self.tenant)
        self.assertEqual((wallet.available, wallet.reserved, wallet.consumed), (15, 0, 5))
        self.assert_balanced()

    def test_expiration_preserves_inflight_and_does_not_renew_released_credits(self):
        now = timezone.now()
        lot = self.free(10, expires_at=now + timedelta(hours=1))
        job = self.job(4)
        other = self.job(3)
        reserve_job(job)
        reserve_job(other)
        with patch("studio.billing.timezone.now", return_value=now + timedelta(hours=2)):
            result = expire_credits(self.tenant)
            self.assertEqual(result["expired_credits"], 3)
            settle_job(job)
            release_job(other, "超时释放")
        lot.refresh_from_db()
        self.assertEqual((lot.available, lot.reserved, lot.consumed, lot.expired), (0, 0, 4, 6))
        self.assert_balanced()

    def test_unknown_deadline_and_deleted_jobs_cannot_charge(self):
        self.free(20)
        job = self.job(5)
        reserve_job(job)
        Job.objects.filter(pk=job.pk).update(status="unknown", unknown_deadline=timezone.now() - timedelta(seconds=1))
        with self.assertRaises(BillingError) as error:
            settle_job(job)
        self.assertEqual(error.exception.code, "UNKNOWN_DEADLINE_PASSED")
        release_job(job, "核验截止")
        other = self.job(5)
        reserve_job(other)
        Job.objects.filter(pk=other.pk).update(deleted_at=timezone.now())
        with self.assertRaises(BillingError):
            settle_job(other)
        release_job(other, "已删除")
        self.assert_balanced()

    def test_recovery_settlement_uses_persisted_current_attempt_not_caller_time(self):
        self.free(20)
        job = self.job(5)
        reserve_job(job)
        now = timezone.now()
        deadline = now - timedelta(seconds=1)
        attempt = Attempt.objects.create(job=job, sequence=1, status="unknown", lease_token="current",
            dispatched_at=now - timedelta(minutes=2), response_received_at=deadline - timedelta(seconds=1),
            checkpoint_path="saved/checkpoint.json")
        Job.objects.filter(pk=job.pk).update(status="unknown", current_attempt=attempt,
            lease_token="current", unknown_deadline=deadline)
        # Stale/tampered caller instances and old lease tokens cannot renew billing.
        job.unknown_deadline = now + timedelta(days=1)
        for credentials in ({}, {"attempt_id":attempt.pk, "lease_token":"old"},
                            {"attempt_id":uuid.uuid4(), "lease_token":"current"}):
            with self.subTest(credentials=credentials):
                with self.assertRaises(BillingError) as error:
                    settle_job(job, **credentials)
                self.assertEqual(error.exception.code, "UNKNOWN_DEADLINE_PASSED")
        settle_job(job, attempt_id=attempt.pk, lease_token="current")
        settle_job(job, attempt_id=attempt.pk, lease_token="current")
        wallet = Wallet.objects.get(tenant=self.tenant)
        self.assertEqual((wallet.available, wallet.reserved, wallet.consumed), (15, 0, 5))
        self.assertEqual(CreditLedger.objects.filter(kind="settle").count(), 1)
        job.refresh_from_db()
        self.assertEqual(job.unknown_deadline, deadline)
        self.assert_balanced()

    def test_recovery_window_never_accepts_late_or_foreign_receipt(self):
        self.free(20)
        job = self.job(5)
        reserve_job(job)
        now = timezone.now()
        deadline = now - timedelta(seconds=1)
        dispatched = deadline - timedelta(minutes=2)
        attempt = Attempt.objects.create(job=job, sequence=1, status="unknown", lease_token="current",
            dispatched_at=dispatched, checkpoint_path="saved/checkpoint.json")
        Job.objects.filter(pk=job.pk).update(status="unknown", current_attempt=attempt,
            lease_token="current", unknown_deadline=deadline)
        for receipt in (None, deadline + timedelta(microseconds=1), dispatched - timedelta(microseconds=1)):
            Attempt.objects.filter(pk=attempt.pk).update(response_received_at=receipt)
            with self.subTest(receipt=receipt):
                with self.assertRaises(BillingError) as error:
                    settle_job(job, attempt_id=attempt.pk, lease_token="current")
                self.assertEqual(error.exception.code, "UNKNOWN_DEADLINE_PASSED")
        Attempt.objects.filter(pk=attempt.pk).update(response_received_at=deadline)
        with patch("studio.billing.timezone.now", return_value=deadline + timedelta(minutes=15)):
            with self.assertRaises(BillingError) as error:
                settle_job(job, attempt_id=attempt.pk, lease_token="current")
            self.assertEqual(error.exception.code, "UNKNOWN_DEADLINE_PASSED")
        another = self.job(1)
        foreign = Attempt.objects.create(job=another, sequence=1, status="unknown", lease_token="current",
            dispatched_at=dispatched, response_received_at=deadline, checkpoint_path="saved/checkpoint.json")
        Job.objects.filter(pk=job.pk).update(current_attempt=foreign)
        with self.assertRaises(BillingError) as error:
            settle_job(job, attempt_id=foreign.pk, lease_token="current")
        self.assertEqual(error.exception.code, "UNKNOWN_DEADLINE_PASSED")
        self.assertEqual(Wallet.objects.get(tenant=self.tenant).consumed, 0)
        self.assert_balanced()

    def test_cross_tenant_asset_is_rejected_without_reservation(self):
        self.free(10)
        other = Tenant.objects.create(name="另一影楼", owner=self.user)
        Asset.objects.filter(pk=self.asset.pk).update(tenant=other)
        with self.assertRaises(BillingError) as error:
            reserve_job(self.job(5))
        self.assertEqual(error.exception.code, "TENANT_MISMATCH")
        self.assertFalse(Reservation.objects.exists())
        self.assert_balanced()

    def test_batch_budget_includes_held_and_settled_credits(self):
        self.free(100)
        batch = Batch.objects.create(tenant=self.tenant, project=self.project, created_by=self.user, max_credits=8)
        first = self.job(5, batch=batch)
        reserve_job(first)
        settle_job(first)
        with self.assertRaises(BillingError) as error:
            reserve_job(self.job(4, batch=batch))
        self.assertEqual(error.exception.code, "BATCH_BUDGET_EXCEEDED")
        reserve_job(self.job(3, batch=batch))
        self.assert_balanced()

    def test_payment_amount_staff_reference_and_duplicate_funding_guards(self):
        order = create_order(self.tenant, self.user, "topup", 100, idempotency_key="payment-guards")
        with self.assertRaises(BillingError):
            confirm_order(order, self.user, "bank-guards", 100)
        with self.assertRaises(BillingError):
            confirm_order(order, self.admin, "bank-guards", 99)
        paid = confirm_order(order, self.admin, "bank-guards", 100)
        self.assertEqual(confirm_order(order, self.admin, "bank-guards", 100).pk, paid.pk)
        another = create_order(self.tenant, self.user, "topup", 100, idempotency_key="second-payment")
        with self.assertRaises(BillingError):
            confirm_order(another, self.admin, "bank-guards", 100)
        with self.assertRaises(BillingError):
            grant_credits(self.tenant, paid.credits, "topup", 100, order=paid, event_key="different-business-key")
        self.assertEqual(CreditLot.objects.count(), 1)
        self.assert_balanced()

    def test_cancelled_order_cannot_be_confirmed(self):
        order = create_order(self.tenant, self.user, "topup", 100, idempotency_key="cancel-order")
        cancel_order(order, self.user)
        cancel_order(order, self.user)
        with self.assertRaises(BillingError):
            confirm_order(order, self.admin, "late-transfer", 100)
        self.assertFalse(CreditLot.objects.exists())

    def test_refund_holds_credits_then_cancels_or_confirms_once(self):
        order = self.topup(100, "4")
        refund = request_refund(order, self.user, "未使用")
        self.assertEqual(request_refund(order, self.user, "重复申请").pk, refund.pk)
        wallet = Wallet.objects.get(tenant=self.tenant)
        self.assertEqual((wallet.available, wallet.reserved), (0, 4))
        with self.assertRaises(BillingError):
            reserve_job(self.job(1))
        cancel_refund(refund, self.admin)
        cancel_refund(refund, self.admin)
        self.assertEqual(Wallet.objects.get(tenant=self.tenant).available, 4)
        refund2 = request_refund(order, self.user, "再次申请")
        self.assertNotEqual(refund.pk, refund2.pk)
        confirm_refund(refund2, self.admin, "refund-bank-1")
        confirm_refund(refund2, self.admin, "refund-bank-1")
        with self.assertRaises(BillingError):
            confirm_refund(refund2, self.admin, "different-refund-bank")
        self.assertEqual(request_refund(order, self.user, "重复回调").pk, refund2.pk)
        summary = finance_summary(self.tenant)
        self.assertEqual((summary["cash_received_cents"], summary["cash_refunded_cents"], summary["cash_net_cents"]), (100, 100, 0))
        self.assertEqual(summary["recognized_revenue_cents"], 0)
        self.assert_balanced()

    def test_refund_rejects_reserved_and_consumed_credit(self):
        order = self.topup(100, "4")
        job = self.job(1)
        reserve_job(job)
        with self.assertRaises(BillingError):
            request_refund(order, self.user, "任务进行中")
        settle_job(job)
        with self.assertRaises(BillingError):
            request_refund(order, self.user, "已消费")
        self.assertFalse(Refund.objects.exists())
        self.assert_balanced()

    def test_membership_renews_without_overlap_or_early_grant(self):
        start = timezone.now()
        plan = self.plan()
        with patch("studio.billing.timezone.now", return_value=start):
            first = self.membership(plan)
            second_order = create_order(self.tenant, self.user, "membership", plan_code=plan.code, idempotency_key="renew-frozen")
            Plan.objects.filter(pk=plan.pk).update(credits=999, seats=9, concurrency=9)
            second = confirm_order(second_order, self.admin, "renew-bank", second_order.amount_cents)
        p1 = MembershipPeriod.objects.get(order=first)
        p2 = MembershipPeriod.objects.get(order=second)
        self.assertEqual(p2.starts_at, p1.ends_at)
        self.assertEqual((p2.credits, p2.seats, p2.concurrency), (60, 2, 2))
        self.assertIsNone(p2.credits_granted_at)
        self.assertEqual(CreditLot.objects.count(), 1)
        self.assertEqual(Wallet.objects.get(tenant=self.tenant).available, 60)
        with patch("studio.billing.timezone.now", return_value=p1.ends_at + timedelta(seconds=1)):
            activate_due_memberships()
            activate_due_memberships()
        self.assertEqual(CreditLot.objects.count(), 2)
        self.assertEqual(Wallet.objects.get(tenant=self.tenant).available, 60)
        self.tenant.refresh_from_db()
        self.assertEqual((self.tenant.seat_limit, self.tenant.concurrency_limit), (2, 2))
        with patch("studio.billing.timezone.now", return_value=p2.ends_at + timedelta(seconds=1)):
            activate_due_memberships()
        self.tenant.refresh_from_db()
        self.assertEqual((self.tenant.plan_code, self.tenant.seat_limit, self.tenant.concurrency_limit), ("trial", 1, 1))
        self.assert_balanced()

    def test_only_unstarted_membership_refunds_and_no_future_credit_grant(self):
        plan = self.plan()
        first = self.membership(plan)
        future = self.membership(plan)
        with self.assertRaises(BillingError) as error:
            request_refund(first, self.user, "生效会员")
        self.assertEqual(error.exception.code, "MEMBERSHIP_ALREADY_STARTED")
        refund = request_refund(future, self.user, "未开始续费")
        confirm_refund(refund, self.admin, "membership-refund-bank")
        period = MembershipPeriod.objects.get(order=future)
        with patch("studio.billing.timezone.now", return_value=period.starts_at + timedelta(seconds=1)):
            activate_due_memberships()
        self.assertFalse(CreditLot.objects.filter(order=future).exists())
        self.assertEqual(finance_summary(self.tenant)["cash_refunded_cents"], future.amount_cents)
        self.assert_balanced()

    def test_pending_membership_refund_blocks_activation_and_new_renewal(self):
        plan = self.plan()
        self.membership(plan)
        future = self.membership(plan)
        refund = request_refund(future, self.user, "待退款")
        pending = create_order(self.tenant, self.user, "membership", plan_code=plan.code, idempotency_key="blocked-renew")
        with self.assertRaises(BillingError) as error:
            confirm_order(pending, self.admin, "blocked-renew-bank", pending.amount_cents)
        self.assertEqual(error.exception.code, "MEMBERSHIP_REFUND_PENDING")
        period = MembershipPeriod.objects.get(order=future)
        after_start = period.starts_at + timedelta(days=1)
        with patch("studio.billing.timezone.now", return_value=after_start):
            activate_due_memberships()
            self.assertFalse(CreditLot.objects.filter(order=future).exists())
            cancel_refund(refund, self.admin)
        period.refresh_from_db()
        self.assertEqual(period.starts_at, after_start)
        self.assertEqual(period.ends_at - period.starts_at, timedelta(days=30))
        self.assertEqual(period.status, "active")
        self.assert_balanced()

    def test_finance_separates_cash_consumption_and_all_dispatched_costs(self):
        self.topup(100, "2")
        job = self.job(1)
        reserve_job(job)
        settle_job(job)
        now = timezone.now()
        Attempt.objects.create(job=job, sequence=1, status="succeeded", dispatched_at=now,
                               estimated_cost_cents=Decimal("50.1250"), actual_cost_cents=Decimal("40.1001"), cost_source="manual")
        Attempt.objects.create(job=job, sequence=2, status="failed", dispatched_at=now, estimated_cost_cents=Decimal("15.2345"))
        Attempt.objects.create(job=job, sequence=3, status="unknown", dispatched_at=now, estimated_cost_cents=Decimal("12.3456"), cost_source="unknown")
        Attempt.objects.create(job=job, sequence=4, status="prepared", estimated_cost_cents=Decimal("9999"))
        ProviderSetting.objects.create(default_api_cost_cents=Decimal("99999"), cost_version=20)
        summary = finance_summary(self.tenant)
        self.assertEqual(summary["cash_received_cents"], 100)
        self.assertEqual(summary["recognized_revenue_cents"], 50)
        self.assertEqual(summary["api_cost_cents"], Decimal("67.6802"))
        self.assertEqual(summary["unconfirmed_cost_cents"], Decimal("27.5801"))
        self.assertEqual(summary["estimated_profit_cents"], Decimal("-17.6802"))
        self.assertEqual(summary["api_call_count"], 3)
        other = Tenant.objects.create(name="隔离影楼", owner=self.user)
        self.topup(300, "4", tenant=other)
        self.assertEqual(finance_summary(self.tenant)["cash_received_cents"], 100)
        self.assertEqual(finance_summary(other)["recognized_revenue_cents"], 0)
        self.assertEqual(finance_summary()["cash_received_cents"], 400)
        self.assert_balanced()

    def test_finance_dates_count_refund_at_confirmation_not_original_payment(self):
        first_day = timezone.now() - timedelta(days=3)
        with patch("studio.billing.timezone.now", return_value=first_day):
            order = self.topup(100, "2")
        second_day = first_day + timedelta(days=1)
        with patch("studio.billing.timezone.now", return_value=second_day):
            refund = request_refund(order, self.user, "未使用")
            confirm_refund(refund, self.admin, "date-refund-bank")
        day1 = finance_summary(self.tenant, start=first_day, end=second_day)
        day2 = finance_summary(self.tenant, start=second_day, end=second_day + timedelta(days=1))
        self.assertEqual((day1["cash_received_cents"], day1["cash_refunded_cents"]), (100, 0))
        self.assertEqual((day2["cash_received_cents"], day2["cash_refunded_cents"], day2["cash_net_cents"]), (0, 100, -100))

    def test_sqlite_cost_aggregation_preserves_four_decimal_places(self):
        job = self.job()
        amount = Decimal("9999999.9999")
        now = timezone.now()
        Attempt.objects.bulk_create([
            Attempt(job=job, sequence=index + 1, status="failed", dispatched_at=now, estimated_cost_cents=amount)
            for index in range(128)
        ])
        summary = finance_summary(self.tenant)
        self.assertEqual(summary["api_cost_cents"], amount * 128)
        self.assertEqual(summary["unconfirmed_cost_cents"], amount * 128)
        self.assertEqual(summary["estimated_profit_cents"], -(amount * 128))

    def test_storage_counters_are_persistent_nonnegative_integers(self):
        job = self.job()
        self.assertEqual((self.asset.stored_bytes, job.output_bytes), (0, 0))
        self.asset.stored_bytes = 4321
        self.asset.save(update_fields=["stored_bytes"])
        Job.objects.filter(pk=job.pk).update(output_bytes=8765)
        self.asset.refresh_from_db()
        job.refresh_from_db()
        self.assertEqual((self.asset.stored_bytes, job.output_bytes), (4321, 8765))
        with self.assertRaises(IntegrityError), transaction.atomic():
            Job.objects.filter(pk=job.pk).update(output_bytes=-1)


class BillingConcurrencyTests(BillingFactories, TransactionTestCase):
    def race(self, functions):
        barrier = Barrier(len(functions), timeout=15)
        def run(function):
            close_old_connections()
            try:
                barrier.wait()
                return ("ok", function())
            except BillingError as error:
                return (error.code, None)
            finally:
                close_old_connections()
        with ThreadPoolExecutor(max_workers=len(functions)) as pool:
            futures = [pool.submit(run, function) for function in functions]
            return [future.result(timeout=45) for future in futures]

    def test_two_workers_cannot_overdraw_one_wallet(self):
        self.free(10)
        first, second = self.job(7), self.job(7)
        results = self.race([lambda: reserve_job(first).pk, lambda: reserve_job(second).pk])
        self.assertCountEqual([r[0] for r in results], ["ok", "INSUFFICIENT_CREDITS"])
        wallet = Wallet.objects.get(tenant=self.tenant)
        self.assertEqual((wallet.available, wallet.reserved), (3, 7))
        self.assertEqual(Reservation.objects.count(), 1)
        self.assert_balanced()

    def test_simultaneous_same_grant_has_one_effect(self):
        functions = [lambda: grant_credits(self.tenant, 30, "trial", event_key="concurrent-grant").pk] * 2
        results = self.race(functions)
        self.assertEqual([r[0] for r in results], ["ok", "ok"])
        self.assertEqual(results[0][1], results[1][1])
        self.assertEqual(Wallet.objects.get(tenant=self.tenant).available, 30)
        self.assertEqual(CreditLot.objects.count(), 1)
        self.assert_balanced()

    def test_payment_confirmation_race_credits_order_once(self):
        order = create_order(self.tenant, self.user, "topup", 100, idempotency_key="concurrent-payment")
        functions = [lambda: confirm_order(order, self.admin, "concurrent-bank", 100).pk] * 2
        results = self.race(functions)
        self.assertEqual([r[0] for r in results], ["ok", "ok"])
        self.assertEqual(CreditLot.objects.count(), 1)
        self.assertEqual(Wallet.objects.get(tenant=self.tenant).available, 4)
        self.assert_balanced()

    def test_refund_and_job_compete_without_double_reservation(self):
        order = self.topup(100, "100")
        job = self.job(20)
        results = self.race([lambda: request_refund(order, self.user, "退款竞态").pk, lambda: reserve_job(job).pk])
        codes = [r[0] for r in results]
        self.assertEqual(codes.count("ok"), 1)
        self.assertTrue("INSUFFICIENT_CREDITS" in codes or "CREDITS_ALREADY_USED" in codes)
        wallet = Wallet.objects.get(tenant=self.tenant)
        self.assertIn((wallet.available, wallet.reserved), [(0, 100), (80, 20)])
        self.assert_balanced()

    def test_simultaneous_settlement_has_one_revenue_event(self):
        self.topup(100, "1")
        job = self.job(1)
        reserve_job(job)
        results = self.race([lambda: settle_job(job).pk, lambda: settle_job(job).pk])
        self.assertEqual([r[0] for r in results], ["ok", "ok"])
        self.assertEqual(CreditLedger.objects.filter(kind="settle").count(), 1)
        self.assertEqual(finance_summary(self.tenant)["recognized_revenue_cents"], 100)
        self.assert_balanced()
