import csv
import io
import json
import uuid
from datetime import datetime, timezone as dt_timezone
from decimal import Decimal

from django.contrib.auth import get_user_model
from django.test import Client, TestCase, override_settings
from django.utils import timezone

from .billing import confirm_order, create_order, ensure_wallet, reserve_job, settle_job
from .models import Asset, Attempt, AuditEvent, Job, MembershipPeriod, Order, Plan, Project, RecipeTemplate, Tenant, TenantMember
from .seed import seed_catalog


@override_settings(IMAGE_API_KEY="unit-test-never-call-provider", PASSWORD_HASHERS=["django.contrib.auth.hashers.MD5PasswordHasher"])
class CommerceTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        seed_catalog()
        User = get_user_model()
        cls.owner = User.objects.create_user(username="commerce-owner@example.com", email="commerce-owner@example.com", password="test-password-843")
        cls.admin = User.objects.create_user(username="commerce-admin@example.com", email="commerce-admin@example.com", password="test-password-843", is_staff=True)
        cls.tenant = Tenant.objects.create(name="商业测试影楼", owner=cls.owner, recharge_rate=Decimal("4"))
        cls.other = Tenant.objects.create(name="另一家影楼", owner=cls.owner, recharge_rate=Decimal("5"))
        TenantMember.objects.create(tenant=cls.tenant, user=cls.owner, role="owner")
        ensure_wallet(cls.tenant)
        ensure_wallet(cls.other)
        cls.project = Project.objects.create(tenant=cls.tenant, name="账务测试项目", category="maternity", created_by=cls.owner)
        cls.asset = Asset.objects.create(tenant=cls.tenant, project=cls.project, uploaded_by=cls.owner,
                                       original="tests/no-disk-asset.jpg", filename="unit-portrait.jpg", mime_type="image/jpeg", width=128, height=192)
    def setUp(self):
        self.client.force_login(self.admin)
    def post(self, path, data):
        return self.client.post(path, json.dumps(data), content_type="application/json")
    def patch(self, path, data):
        return self.client.patch(path, json.dumps(data), content_type="application/json")
    def plan_payload(self, **overrides):
        value = {"code": "studio_custom", "name": "自定义商业会员", "price_cents": 39900, "credits": 1500,
                 "seats": 4, "concurrency": 3, "storage_mb": 50000, "features": ["客户项目管理", "先审样片再批量处理"]}
        value.update(overrides)
        return value
    def csv(self, params):
        response = self.client.get("/api/admin/finance/export", params)
        self.assertEqual(response.status_code, 200, response.content[:500])
        self.assertIn("text/csv", response["Content-Type"])
        self.assertIn("attachment;", response["Content-Disposition"])
        self.assertIn("no-store", response["Cache-Control"])
        return list(csv.DictReader(io.StringIO(response.content.decode("utf-8-sig"))))
    def topup(self, tenant=None, amount=10000):
        order = create_order(tenant or self.tenant, self.owner, "topup", amount_cents=amount, idempotency_key="unit-order:" + str(uuid.uuid4()))
        return confirm_order(order, self.admin, "unit-payment:" + str(uuid.uuid4()), amount)
    def job(self):
        return Job.objects.create(tenant=self.tenant, project=self.project, asset=self.asset, created_by=self.owner,
                                  category="maternity", tier="standard", credits=5, idempotency_key="unit-job:" + str(uuid.uuid4()))

    def test_commerce_requires_platform_admin(self):
        self.client.logout()
        for route in ("/api/admin/plans", "/api/admin/finance/export"):
            self.assertEqual(self.client.get(route).status_code, 401)
        self.client.force_login(self.owner)
        self.assertEqual(self.client.get("/api/admin/plans").status_code, 403)
        self.assertEqual(self.post("/api/admin/plans", self.plan_payload()).status_code, 403)
        self.assertEqual(self.patch("/api/admin/plans/studio", {"name": "越权"}).status_code, 403)
        self.assertEqual(self.client.get("/api/admin/finance/export").status_code, 403)

    def test_create_is_unpublished_until_explicitly_activated(self):
        response = self.post("/api/admin/plans", self.plan_payload())
        self.assertEqual(response.status_code, 200, response.content)
        self.assertFalse(response.json()["plan"]["is_active"])
        self.assertEqual(response.json()["plan"]["duration_days"], 30)
        self.client.logout()
        public_codes = {p["code"] for p in self.client.get("/api/bootstrap").json()["plans"]}
        self.assertNotIn("studio_custom", public_codes)
        self.client.force_login(self.admin)
        self.assertEqual(self.patch("/api/admin/plans/studio_custom", {"is_active": True}).status_code, 200)
        self.client.logout()
        public_codes = {p["code"] for p in self.client.get("/api/bootstrap").json()["plans"]}
        self.assertIn("studio_custom", public_codes)
        self.assertEqual(AuditEvent.objects.filter(action="plan.create").count(), 1)
        self.assertEqual(AuditEvent.objects.filter(action="plan.update").count(), 1)

    def test_plan_numeric_and_text_validation(self):
        bad_values = [
            {"price_cents": 0}, {"price_cents": 100.5}, {"price_cents": True}, {"price_cents": 10000001},
            {"credits": 0}, {"credits": "2.5"}, {"seats": 101}, {"concurrency": 17}, {"storage_mb": 0},
            {"name": ""}, {"code": "trial"}, {"code": "INVALID"}, {"code": "x"}, {"code": "a" * 65},
            {"features": "全部功能"}, {"features": ["a", "a"]}, {"features": ["a"] * 13},
            {"features": [False]}, {"features": ["x" * 121]}, {"is_active": "false"},
            {"duration_days": 365}, {"extra": "untrusted"},
        ]
        for fields in bad_values:
            with self.subTest(fields=fields):
                self.assertEqual(self.post("/api/admin/plans", self.plan_payload(**fields)).status_code, 400)
        self.assertFalse(Plan.objects.filter(code="studio_custom").exists())

    def test_duplicate_and_immutable_plan_code(self):
        self.assertEqual(self.post("/api/admin/plans", self.plan_payload()).status_code, 200)
        self.assertEqual(self.post("/api/admin/plans", self.plan_payload()).status_code, 409)
        self.assertEqual(self.patch("/api/admin/plans/studio_custom", {"code": "another_code"}).status_code, 400)
        self.assertEqual(self.patch("/api/admin/plans/studio_custom", {}).status_code, 400)
        self.assertEqual(self.client.delete("/api/admin/plans/studio_custom").status_code, 405)
        self.assertTrue(Plan.objects.filter(code="studio_custom").exists())

    def test_existing_order_and_period_keep_original_product_snapshot(self):
        plan = Plan.objects.get(code="studio")
        order = create_order(self.tenant, self.owner, "membership", plan_code=plan.code, idempotency_key="old-plan-order")
        original = dict(order.product_snapshot)
        response = self.patch("/api/admin/plans/studio", {"name": "新会员名称", "price_cents": 49900, "credits": 2000, "seats": 8, "concurrency": 6, "storage_mb": 102400})
        self.assertEqual(response.status_code, 200, response.content)
        order.refresh_from_db()
        self.assertEqual(order.product_snapshot, original)
        self.assertEqual(order.amount_cents, original["amount_cents"])
        paid = confirm_order(order, self.admin, "snapshot-proof-001", original["amount_cents"])
        period = MembershipPeriod.objects.get(order=paid)
        self.assertEqual(period.credits, original["credits"])
        self.assertEqual(period.seats, original["seats"])
        self.assertEqual(period.concurrency, original["concurrency"])
        later = create_order(self.tenant, self.owner, "membership", plan_code=plan.code, idempotency_key="new-plan-order")
        self.assertEqual(later.amount_cents, 49900)
        self.assertEqual(later.credits, 2000)
        self.assertEqual(later.product_snapshot["seats"], 8)

    def test_inactive_plan_blocks_new_sales_but_honors_pending_order(self):
        order = create_order(self.tenant, self.owner, "membership", plan_code="studio", idempotency_key="retired-plan-order")
        self.assertEqual(self.patch("/api/admin/plans/studio", {"is_active": False}).status_code, 200)
        self.client.force_login(self.owner)
        response = self.post("/api/orders", {"kind": "membership", "plan_code": "studio", "idempotency_key": "new-retired-order"})
        self.assertEqual(response.status_code, 409, response.content)
        self.assertEqual(confirm_order(order, self.admin, "retired-plan-receipt", order.amount_cents).status, "paid")
        self.assertEqual(MembershipPeriod.objects.filter(order=order).count(), 1)

    def test_plan_mutations_enforce_csrf(self):
        client = Client(enforce_csrf_checks=True)
        client.force_login(self.admin)
        response = client.post("/api/admin/plans", json.dumps(self.plan_payload()), content_type="application/json")
        self.assertEqual(response.status_code, 403)
        token = client.get("/api/bootstrap").json()["csrf_token"]
        response = client.post("/api/admin/plans", json.dumps(self.plan_payload()), content_type="application/json", HTTP_X_CSRFTOKEN=token)
        self.assertEqual(response.status_code, 200, response.content)

    def test_template_filters_and_server_pagination_preserve_revisions(self):
        response = self.client.get("/api/admin/templates", {"page": 2, "page_size": 5, "category": "maternity", "tier": "standard"})
        self.assertEqual(response.status_code, 200, response.content)
        value = response.json()
        expected = RecipeTemplate.objects.filter(category="maternity", tier="standard").count()
        self.assertEqual(value["total"], expected)
        self.assertLessEqual(len(value["templates"]), 5)
        self.assertTrue(all(t["category"] == "maternity" and t["tier"] == "standard" for t in value["templates"]))
        self.assertTrue(all(t["revisions"] for t in value["templates"]))
        self.assertEqual(self.client.get("/api/admin/templates", {"page": 0}).status_code, 400)
        self.assertEqual(self.client.get("/api/admin/templates", {"page": 1, "tier": "bad"}).status_code, 400)
        self.assertEqual(self.client.get("/api/admin/templates", {"page": 1, "q": "no-such-style-9971"}).json()["total"], 0)

    def test_summary_separates_cash_consumption_and_precise_estimated_cost(self):
        self.topup()
        job = self.job()
        reserve_job(job)
        settle_job(job)
        Attempt.objects.create(job=job, sequence=1, status="succeeded", dispatched_at=timezone.now(),
                               estimated_cost_cents=Decimal("50.1234"), actual_cost_cents=Decimal("40.1234"), cost_source="manual")
        Attempt.objects.create(job=job, sequence=2, status="unknown", dispatched_at=timezone.now(),
                               estimated_cost_cents=Decimal("25.9876"), cost_source="estimated")
        Attempt.objects.create(job=job, sequence=3, status="prepared", estimated_cost_cents=Decimal("9999"))
        rows = self.csv({"kind": "summary", "tenant_id": str(self.tenant.pk)})
        self.assertEqual(len(rows), 1)
        row = rows[0]
        self.assertEqual(Decimal(row["实际收款元"]), Decimal("100"))
        self.assertEqual(Decimal(row["消费分摊收入元"]), Decimal("1.25"))
        self.assertEqual(Decimal(row["模型成本元（含估算）"]), Decimal("0.66111"))
        self.assertEqual(Decimal(row["已核实成本元"]), Decimal("0.401234"))
        self.assertEqual(Decimal(row["待核实成本元"]), Decimal("0.259876"))
        self.assertEqual(Decimal(row["估算毛利元"]), Decimal("0.58889"))
        self.assertEqual(row["计费调用次数"], "2")
        self.assertEqual(row["待核实调用次数"], "1")

    def test_export_calls_include_failed_unknown_and_free_verified_calls(self):
        job = self.job()
        for sequence, status, estimated, actual, source in [(1, "failed", "0.0001", None, "estimated"), (2, "unknown", "50", None, "estimated"), (3, "succeeded", "50", "0", "manual")]:
            Attempt.objects.create(job=job, sequence=sequence, status=status, dispatched_at=timezone.now(),
                                   estimated_cost_cents=Decimal(estimated), actual_cost_cents=None if actual is None else Decimal(actual), cost_source=source)
        Attempt.objects.create(job=job, sequence=4, status="prepared", estimated_cost_cents=Decimal("500"))
        rows = self.csv({"kind": "calls", "tenant_id": str(self.tenant.pk)})
        self.assertEqual(len(rows), 3)
        indexed = {row["调用序号"]: row for row in rows}
        self.assertEqual(Decimal(indexed["1"]["本次计入成本元"]), Decimal("0.000001"))
        self.assertEqual(indexed["1"]["费用依据"], "待核实（含估算）")
        self.assertEqual(Decimal(indexed["3"]["已核实实际成本元"]), Decimal("0"))
        self.assertEqual(indexed["3"]["费用依据"], "已核实：manual")
        self.assertEqual(len(self.csv({"kind": "calls", "status": "unknown"})), 1)

    def test_csv_injection_is_neutralized_and_tenant_filter_is_exact(self):
        self.tenant.name = '=HYPERLINK("https://example.invalid")'
        self.tenant.save(update_fields=["name"])
        order = self.topup()
        order.customer_note = "  @SUM(1,2)"
        order.save(update_fields=["customer_note"])
        self.topup(self.other)
        rows = self.csv({"kind": "orders", "tenant_id": str(self.tenant.pk), "status": "paid"})
        self.assertEqual(len(rows), 1)
        self.assertTrue(rows[0]["影楼名称"].startswith("'="))
        self.assertTrue(rows[0]["客户说明"].startswith("'  @"))
        self.assertEqual(rows[0]["影楼编号"], str(self.tenant.pk))
        self.assertEqual(AuditEvent.objects.filter(action="finance.export").count(), 1)

    def test_export_date_boundaries_use_inclusive_shanghai_dates(self):
        times = [
            datetime(2026, 11, 8, 15, 59, 59, tzinfo=dt_timezone.utc),
            datetime(2026, 11, 8, 16, 0, 0, tzinfo=dt_timezone.utc),
            datetime(2026, 11, 9, 15, 59, 59, tzinfo=dt_timezone.utc),
            datetime(2026, 11, 9, 16, 0, 0, tzinfo=dt_timezone.utc),
        ]
        expected = []
        for index, created in enumerate(times):
            order = create_order(self.tenant, self.owner, "topup", amount_cents=100, idempotency_key="dated-order-" + str(index))
            Order.objects.filter(pk=order.pk).update(created_at=created)
            if index in (1, 2):
                expected.append(order.number)
        rows = self.csv({"kind": "orders", "start": "2026-11-09", "end": "2026-11-09"})
        self.assertEqual([r["订单编号"] for r in rows], expected)

    def test_export_rejects_ambiguous_or_invalid_filters(self):
        for params in ({"kind": "bad"}, {"kind": "summary", "status": "paid"}, {"kind": "orders", "status": "succeeded"},
                       {"start": "2026-02-30"}, {"start": "2026-11-10", "end": "2026-11-09"}, {"start": "2026-1-1"},
                       {"tenant_id": "bad"}, {"start": "1900-01-01"}, {"private": "1"}):
            with self.subTest(params=params):
                self.assertEqual(self.client.get("/api/admin/finance/export", params).status_code, 400)
        self.assertEqual(self.client.get("/api/admin/finance/export?kind=orders&kind=summary").status_code, 400)
        self.assertEqual(self.client.get("/api/admin/finance/export", {"tenant_id": str(uuid.uuid4())}).status_code, 404)

    def test_overview_operational_counts_come_from_full_records(self):
        create_order(self.tenant, self.owner, "topup", amount_cents=100, idempotency_key="pending-order-overview")
        job = self.job()
        Job.objects.filter(pk=job.pk).update(status="unknown")
        response = self.client.get("/api/admin/overview")
        self.assertEqual(response.status_code, 200, response.content)
        operations = response.json()["operations"]
        self.assertEqual(operations["pending_orders"], 1)
        self.assertEqual(operations["unknown_jobs"], 1)
        self.assertEqual(operations["tenant_count"], 2)
        self.assertEqual(operations["active_plans"], Plan.objects.filter(is_active=True).count())

    def test_template_create_rejects_non_string_category(self):
        response = self.post("/api/admin/templates", {"category": ["maternity"], "tier": "standard", "style_key": "new_test",
                                                     "style_name": "测试", "name": "测试配方", "prompt": "保留照片真实结构"})
        self.assertEqual(response.status_code, 400, response.content)

