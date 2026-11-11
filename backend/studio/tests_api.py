import io,json,tempfile,uuid,shutil
from pathlib import Path
from decimal import Decimal
from django.test import TestCase,Client,override_settings
from django.contrib.auth import get_user_model
from django.core.files.uploadedfile import SimpleUploadedFile
from django.core.files.base import ContentFile
from django.utils import timezone
from PIL import Image
from .models import *
from .seed import seed_catalog
from .billing import ensure_wallet,grant_credits,settle_job
from .views_assets import save_upload

def image_upload(name="portrait.jpg"):
    b=io.BytesIO();Image.new("RGB",(128,192),(180,150,130)).save(b,"JPEG")
    return SimpleUploadedFile(name,b.getvalue(),content_type="image/jpeg")

@override_settings(IMAGE_API_KEY="unit-test-no-network",PASSWORD_HASHERS=["django.contrib.auth.hashers.MD5PasswordHasher"])
class ApiContractTests(TestCase):
    def setUp(self):
        self.temp=tempfile.mkdtemp(prefix="studio-api-test-")
        self.ov=override_settings(MEDIA_ROOT=Path(self.temp),PRIVATE_STORAGE_ROOT=Path(self.temp),ALLOWED_HOSTS=["testserver"])
        self.ov.enable()
        seed_catalog()
        U=get_user_model()
        self.a=U.objects.create_user(username="a@example.com",email="a@example.com",password="SecureTest-379",first_name="甲")
        self.b=U.objects.create_user(username="b@example.com",email="b@example.com",password="SecureTest-379")
        self.admin=U.objects.create_user(username="admin@example.com",email="admin@example.com",password="SecureTest-379",is_staff=True)
        self.ta=Tenant.objects.create(name="甲影楼",owner=self.a,recharge_rate=Decimal("4"),storage_limit_mb=100)
        self.tb=Tenant.objects.create(name="乙影楼",owner=self.b)
        TenantMember.objects.create(tenant=self.ta,user=self.a,role="owner")
        TenantMember.objects.create(tenant=self.tb,user=self.b,role="owner")
        ensure_wallet(self.ta);ensure_wallet(self.tb)
        grant_credits(self.ta,100,"compensation",event_key="test:initial")
        self.project=Project.objects.create(tenant=self.ta,name="样片",category="maternity",created_by=self.a)
        self.otherproject=Project.objects.create(tenant=self.tb,name="私有项目",category="maternity",created_by=self.b)
        self.asset=save_upload(image_upload(),self.project,self.a)
        self.otherasset=save_upload(image_upload(),self.otherproject,self.b)
        self.template=RecipeTemplate.objects.get(category="maternity",tier="standard",style_key="cream")
        self.client.force_login(self.a)
        self.client.get("/api/bootstrap")
    def tearDown(self):
        self.ov.disable();shutil.rmtree(self.temp,ignore_errors=True)
    def post(self,url,data): return self.client.post(url,json.dumps(data),content_type="application/json")
    def payload(self,**extra):
        p={"asset_ids":[str(self.asset.pk)],"project_id":str(self.project.pk),"template_id":str(self.template.pk),"custom_prompt":"","options":{},"max_credits":20,"idempotency_key":str(uuid.uuid4())}
        p.update(extra);return p
    def test_bootstrap_and_catalog(self):
        r=self.client.get("/api/bootstrap");self.assertEqual(r.status_code,200)
        self.assertEqual(len(r.json()["templates"]),RecipeTemplate.objects.filter(status="published").count())
        self.assertEqual(r.json()["active_tenant"]["id"],str(self.ta.pk))
        self.assertNotIn("api_cost_override_cents",r.json()["active_tenant"])
    def test_anonymous_cannot_access_private_media(self):
        self.client.logout()
        self.assertEqual(self.client.get(f"/api/media/assets/{self.asset.pk}/original").status_code,401)
        self.assertEqual(self.client.get("/api/projects").status_code,401)
    def test_tenant_isolation_lists_media_and_jobs(self):
        self.assertEqual(self.client.get("/api/assets",{"project_id":str(self.otherproject.pk)}).json()["assets"],[])
        self.assertEqual(self.client.get(f"/api/media/assets/{self.otherasset.pk}/original").status_code,404)
        self.assertEqual(self.post("/api/jobs",self.payload(asset_ids=[str(self.otherasset.pk)])).status_code,404)
        self.assertEqual(Job.objects.count(),0)
    def test_admin_endpoints_reject_tenant_owner(self):
        r=self.client.patch("/api/admin/settings",json.dumps({"default_api_cost_cents":"1"}),content_type="application/json")
        self.assertEqual(r.status_code,403)
        self.assertEqual(self.client.get("/api/admin/overview").status_code,403)
    def test_funds_role_cannot_view_photo(self):
        u=get_user_model().objects.create_user(username="finance@example.com",password="anything")
        TenantMember.objects.create(tenant=self.ta,user=u,role="billing")
        self.client.force_login(u);self.client.get("/api/bootstrap")
        self.assertEqual(self.client.get(f"/api/media/assets/{self.asset.pk}/original").status_code,404)
        self.assertEqual(self.client.get("/api/wallet").status_code,200)
    def test_csrf_is_enforced(self):
        c=Client(enforce_csrf_checks=True);c.force_login(self.a)
        self.assertEqual(c.post("/api/projects",json.dumps({"name":"x"}),content_type="application/json").status_code,403)
        token=c.get("/api/bootstrap").json()["csrf_token"]
        self.assertEqual(c.post("/api/projects",json.dumps({"name":"x","category":"maternity"}),content_type="application/json",HTTP_X_CSRFTOKEN=token).status_code,200)
    def test_registration_cannot_escalate_and_receives_trial_once(self):
        self.client.logout()
        r=self.post("/api/auth/register",{"email":"new@example.com","name":"新客户","studio_name":"新影楼","password":"Good-Pass-8392","terms_accepted":True,"is_staff":True,"recharge_rate":"9999"})
        self.assertEqual(r.status_code,200,r.content)
        self.assertFalse(r.json()["user"]["is_staff"])
        self.assertEqual(r.json()["wallet"]["available"],30)
        self.assertEqual(r.json()["active_tenant"]["recharge_rate"],"4.0000")
        self.assertEqual(self.post("/api/auth/register",{"email":"new@example.com","name":"新客户","studio_name":"重复","password":"Good-Pass-8392","terms_accepted":True}).status_code,409)
    def test_job_reservation_idempotency_and_no_client_price(self):
        p=self.payload(credits=0)
        a=self.post("/api/jobs",p);self.assertEqual(a.status_code,200,a.content)
        j=Job.objects.get();self.assertEqual(j.credits,5)
        self.assertEqual(Wallet.objects.get(tenant=self.ta).available,95)
        b=self.post("/api/jobs",p);self.assertEqual(b.status_code,200,b.content);self.assertEqual(Job.objects.count(),1)
        p["custom_prompt"]="改要求"
        self.assertEqual(self.post("/api/jobs",p).status_code,409)
    def test_job_budget_and_cross_tenant_are_atomic(self):
        self.assertEqual(self.post("/api/jobs",self.payload(max_credits=1)).status_code,400)
        self.assertEqual(Wallet.objects.get(tenant=self.ta).available,100)
        self.assertEqual(Job.objects.count(),0)
    def test_cancel_releases_once(self):
        result=self.post("/api/jobs",self.payload());self.assertEqual(result.status_code,200,result.content)
        j=Job.objects.get()
        self.assertEqual(self.post(f"/api/jobs/{j.pk}/cancel",{}).status_code,200)
        self.assertEqual(self.post(f"/api/jobs/{j.pk}/cancel",{}).status_code,200)
        self.assertEqual(Wallet.objects.get(tenant=self.ta).available,100)
        self.assertEqual(Wallet.objects.get(tenant=self.ta).reserved,0)
    def test_batch_requires_approved_matching_sample(self):
        a2=save_upload(image_upload("second.jpg"),self.project,self.a)
        r=self.post("/api/jobs",self.payload(asset_ids=[str(self.asset.pk),str(a2.pk)]))
        self.assertEqual(r.status_code,400)
        self.assertEqual(r.json()["error"]["code"],"sample_required")
    def test_direct_batch_quotes_and_reserves_every_asset_once(self):
        second = save_upload(image_upload("second.jpg"), self.project, self.a)
        ids = [str(self.asset.pk), str(second.pk)]
        payload = self.payload(asset_ids=ids, batch_mode="direct", max_credits=10)
        quote = self.post("/api/jobs/quote", payload).json()
        self.assertFalse(quote["sample_required"])
        self.assertEqual((quote["count"], quote["total_credits"], quote["reused_count"]), (2, 10, 0))
        self.assertEqual(self.post("/api/jobs", {**payload, "max_credits": 5}).json()["error"]["code"], "budget_exceeded")
        self.assertFalse(Job.objects.exists())
        result = self.post("/api/jobs", payload).json()
        self.assertCountEqual([job["asset_id"] for job in result["jobs"]], ids)
        self.assertEqual(self.post("/api/jobs", payload).json()["batch_id"], result["batch_id"])
        self.assertEqual(Job.objects.count(), 2)
        wallet = Wallet.objects.get(tenant=self.ta)
        self.assertEqual((wallet.available, wallet.reserved), (90, 10))
        del payload["batch_mode"]
        self.assertEqual(self.post("/api/jobs", payload).status_code, 409)

    def test_rejects_ambiguous_batch_modes(self):
        for fields in ({"batch_mode": "unexpected"}, {"batch_mode": "direct", "sample_job_id": str(uuid.uuid4())}):
            for endpoint in ("/api/jobs/quote", "/api/jobs"):
                with self.subTest(fields=fields, endpoint=endpoint):
                    self.assertEqual(self.post(endpoint, self.payload(**fields)).json()["error"]["code"], "invalid_batch_mode")
    def test_locked_background_requires_region(self):
        r=self.post("/api/jobs/quote",self.payload(options={"background_mode":"locked"}))
        self.assertEqual(r.status_code,400)
        r=self.post("/api/jobs/quote",self.payload(options={"region":{"x":0.9,"y":0,"width":0.5,"height":0.7}}))
        self.assertEqual(r.status_code,400)
    def test_order_rate_snapshot_and_duplicate_payment(self):
        r=self.post("/api/orders",{"kind":"topup","amount_cents":10000,"idempotency_key":"test-order-100"})
        self.assertEqual(r.status_code,200,r.content)
        oid=r.json()["order"]["id"];self.assertEqual(r.json()["order"]["credits"],400)
        self.client.force_login(self.admin)
        r=self.client.patch(f"/api/admin/tenants/{self.ta.pk}",json.dumps({"recharge_rate":"8"}),content_type="application/json")
        self.assertEqual(r.status_code,200,r.content)
        p={"payment_reference":"BANK-RECEIPT-001","paid_amount_cents":10000}
        self.assertEqual(self.post(f"/api/admin/orders/{oid}/confirm",p).status_code,200)
        self.assertEqual(self.post(f"/api/admin/orders/{oid}/confirm",p).status_code,200)
        self.assertEqual(CreditLot.objects.get(order_id=oid).original_credits,400)
        self.assertEqual(Wallet.objects.get(tenant=self.ta).available,500)
        summary=self.client.get("/api/admin/overview")
        self.assertEqual(summary.status_code,200,summary.content)
        self.assertEqual(summary.json()["summary"]["cash_received_cents"],10000)
    def test_bad_upload_is_rejected_and_no_asset_added(self):
        count=Asset.objects.count()
        r=self.client.post("/api/assets",{"project_id":str(self.project.pk),"files":SimpleUploadedFile("evil.svg",b"<svg onload='x'/>",content_type="image/svg+xml")})
        self.assertEqual(r.status_code,200,r.content);self.assertTrue(r.json()["errors"])
        self.assertEqual(Asset.objects.count(),count)
    def test_foreign_export_is_rejected(self):
        r=self.post("/api/export",{"job_ids":[str(uuid.uuid4())]})
        self.assertEqual(r.status_code,403)
    def test_delete_tombstones_and_releases_queued_job(self):
        self.post("/api/jobs",self.payload());j=Job.objects.get()
        r=self.client.delete(f"/api/assets/{self.asset.pk}")
        self.assertEqual(r.status_code,200,r.content)
        j.refresh_from_db();self.assertIsNotNone(j.deleted_at);self.assertEqual(j.status,"cancelled")
        self.assertEqual(Wallet.objects.get(tenant=self.ta).available,100)
        self.assertEqual(self.client.get(f"/api/media/assets/{self.asset.pk}/original").status_code,404)
    def test_unknown_options_cannot_override_model(self):
        self.assertEqual(self.post("/api/jobs/quote",self.payload(options={"model":"other"})).status_code,400)
    def test_login_attempt_limit(self):
        self.client.logout()
        for n in range(8): self.assertEqual(self.post("/api/auth/login",{"email":"a@example.com","password":"bad"}).status_code,401)
        self.assertEqual(self.post("/api/auth/login",{"email":"a@example.com","password":"bad"}).status_code,429)

    def test_platform_cost_is_not_exposed_in_quotes_or_job_snapshots(self):
        quote=self.post("/api/jobs/quote",self.payload()).json()
        self.assertNotIn("estimated_cost_cents",quote["recipe_summary"])
        self.assertNotIn("cost_version",quote["recipe_summary"])
        job=self.post("/api/jobs",self.payload()).json()["jobs"][0]
        self.assertNotIn("estimated_cost_cents",job["recipe_snapshot"])
        self.assertNotIn("request_hash",job["recipe_snapshot"])
    def test_reused_sample_is_excluded_from_quote_and_batch_budget(self):
        created=self.post("/api/jobs",self.payload()).json()["jobs"][0]
        j=Job.objects.get(pk=created["id"]);j.status="succeeded";j.review_status="approved";j.output="test-sample.png";j.save()
        settle_job(j)
        second=save_upload(image_upload("batch.jpg"),self.project,self.a)
        p=self.payload(asset_ids=[str(self.asset.pk),str(second.pk)],sample_job_id=str(j.pk),max_credits=5)
        quote=self.post("/api/jobs/quote",p)
        self.assertEqual(quote.status_code,200,quote.content)
        self.assertEqual(quote.json()["total_credits"],5)
        self.assertEqual(quote.json()["count"],1)
        result=self.post("/api/jobs",p)
        self.assertEqual(result.status_code,200,result.content)
        self.assertEqual(len(result.json()["jobs"]),1)
        self.assertEqual(Wallet.objects.get(tenant=self.ta).available,90)
    def test_compensation_requires_idempotency_and_never_duplicates(self):
        self.client.force_login(self.admin)
        url=f"/api/admin/tenants/{self.ta.pk}/credits"
        self.assertEqual(self.post(url,{"credits":10,"note":"联测补偿"}).status_code,400)
        payload={"credits":10,"note":"联测补偿","idempotency_key":"fixed-compensation-test"}
        self.assertEqual(self.post(url,payload).status_code,200)
        self.assertEqual(self.post(url,payload).status_code,200)
        self.assertEqual(Wallet.objects.get(tenant=self.ta).available,110)
        payload["credits"]=20
        self.assertEqual(self.post(url,payload).status_code,409)
    def test_tenant_admin_cannot_invite_another_admin(self):
        self.ta.seat_limit=4;self.ta.save()
        member=get_user_model().objects.create_user(username="manager@example.com",email="manager@example.com",password="SecureTest-379")
        TenantMember.objects.create(tenant=self.ta,user=member,role="admin")
        self.client.force_login(member);self.client.get("/api/bootstrap")
        self.assertEqual(self.post("/api/team/invite",{"email":"next@example.com","role":"admin"}).status_code,403)
        self.assertEqual(self.post("/api/team/invite",{"email":"next@example.com","role":"operator"}).status_code,200)
    def test_seat_downgrade_blocks_extra_member_write_but_preserves_read(self):
        member=get_user_model().objects.create_user(username="operator@example.com",password="SecureTest-379")
        TenantMember.objects.create(tenant=self.ta,user=member,role="operator")
        self.client.force_login(member);self.client.get("/api/bootstrap")
        self.assertEqual(self.client.get("/api/projects").status_code,200)
        self.assertEqual(self.post("/api/projects",{"name":"不应新建","category":"maternity"}).status_code,403)
    def test_retention_dry_run_and_real_private_file_cleanup(self):
        from datetime import timedelta
        from django.core.management import call_command
        target=Path(self.asset.original.path)
        Asset.objects.filter(pk=self.asset.pk).update(created_at=timezone.now()-timedelta(days=40),media_expires_at=None)
        call_command("purge_expired_assets",dry_run=True,stdout=io.StringIO())
        self.asset.refresh_from_db();self.assertIsNone(self.asset.deleted_at);self.assertTrue(target.exists())
        with self.captureOnCommitCallbacks(execute=True):
            call_command("purge_expired_assets",stdout=io.StringIO())
        self.asset.refresh_from_db();self.assertIsNotNone(self.asset.deleted_at);self.assertFalse(target.exists())
        self.assertEqual(CreditLot.objects.get(tenant=self.ta).available,100)
        self.assertEqual(self.client.get(f"/api/media/assets/{self.asset.pk}/original").status_code,404)

    def test_drag_region_accepts_floating_coordinates(self):
        payload=self.payload(options={"background_mode":"locked","region":{"x":0.1234567890123456,"y":0.1234567890123456,"width":0.6012345678901234,"height":0.6012345678901234}})
        response=self.post("/api/jobs/quote",payload)
        self.assertEqual(response.status_code,200,response.content)
        self.assertEqual(response.json()["recipe_summary"]["options"]["region"]["x"],0.123457)
    def test_deleted_between_validation_and_lock_never_reserves(self):
        from unittest.mock import patch
        from . import views_jobs
        original=views_jobs.validated_request
        def racing_validation(request,data):
            validated=original(request,data)
            Asset.objects.filter(pk=self.asset.pk).update(deleted_at=timezone.now())
            return validated
        with patch("studio.views_jobs.validated_request",side_effect=racing_validation):
            response=self.post("/api/jobs",self.payload())
        self.assertEqual(response.status_code,409,response.content)
        self.assertEqual(Job.objects.count(),0)
        self.assertEqual(Wallet.objects.get(tenant=self.ta).available,100)

    def test_explicit_sample_is_checked_even_for_one_new_photo(self):
        result=self.post("/api/jobs",self.payload())
        sample=Job.objects.get(pk=result.json()["jobs"][0]["id"])
        sample.status="succeeded";sample.review_status="approved";sample.output="test-sample.png";sample.save()
        settle_job(sample)
        second=save_upload(image_upload("single-new.jpg"),self.project,self.a)
        data=self.payload(asset_ids=[str(second.pk)],sample_job_id=str(sample.pk),custom_prompt="这是另一种配方",max_credits=5)
        before=Wallet.objects.get(tenant=self.ta).available
        quote=self.post("/api/jobs/quote",data)
        self.assertEqual(quote.status_code,400,quote.content)
        self.assertEqual(quote.json()["error"]["code"],"sample_mismatch")
        self.assertEqual(self.post("/api/jobs",data).status_code,400)
        self.assertEqual(Job.objects.count(),1)
        self.assertEqual(Wallet.objects.get(tenant=self.ta).available,before)
        data["custom_prompt"]=""
        self.assertEqual(self.post("/api/jobs",data).status_code,200)
        self.assertEqual(Job.objects.count(),2)
    def test_reusing_only_sample_accepts_zero_budget_without_new_job(self):
        result=self.post("/api/jobs",self.payload())
        sample=Job.objects.get(pk=result.json()["jobs"][0]["id"])
        sample.status="succeeded";sample.review_status="approved";sample.output="test-sample.png";sample.save()
        settle_job(sample)
        before=Wallet.objects.get(tenant=self.ta).available
        data=self.payload(sample_job_id=str(sample.pk),max_credits=0)
        quote=self.post("/api/jobs/quote",data)
        self.assertEqual(quote.status_code,200,quote.content)
        self.assertEqual(quote.json()["total_credits"],0)
        result=self.post("/api/jobs",data)
        self.assertEqual(result.status_code,200,result.content)
        self.assertTrue(result.json()["reused_sample"])
        self.assertEqual(Job.objects.count(),1)
        self.assertEqual(Wallet.objects.get(tenant=self.ta).available,before)
