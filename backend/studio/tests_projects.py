"""Commercial dashboard, public identity and project lifecycle regressions. No network."""
import json
import uuid
from datetime import date,timedelta
from django.contrib.auth import get_user_model
from django.test import TestCase,override_settings
from django.utils import timezone
from .models import Asset,Job,Project,Tenant,TenantMember,RecipeTemplate,ProviderSetting,Wallet
from .seed import seed_catalog
from .billing import ensure_wallet,grant_credits
from .branding import BRAND_NAME,PUBLIC_MODEL_NAME,PUBLIC_MODEL_STATEMENT

@override_settings(IMAGE_API_KEY="isolated-no-network",PASSWORD_HASHERS=["django.contrib.auth.hashers.MD5PasswordHasher"])
class CommercialProjectTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        seed_catalog()
        U=get_user_model()
        cls.owner=U.objects.create_user(username="owner-project@example.com",email="owner-project@example.com",password="Test-project-93")
        cls.other=U.objects.create_user(username="other-project@example.com",password="Test-project-93")
        cls.finance=U.objects.create_user(username="finance-project@example.com",password="Test-project-93")
        cls.staff=U.objects.create_user(username="staff-project@example.com",password="Test-project-93",is_staff=True)
        cls.tenant=Tenant.objects.create(name="测试星绘影楼",owner=cls.owner,seat_limit=3,storage_limit_mb=100)
        cls.foreign=Tenant.objects.create(name="另一家影楼",owner=cls.other)
        TenantMember.objects.create(tenant=cls.tenant,user=cls.owner,role="owner")
        TenantMember.objects.create(tenant=cls.tenant,user=cls.finance,role="billing")
        TenantMember.objects.create(tenant=cls.foreign,user=cls.other,role="owner")
        ensure_wallet(cls.tenant)
        grant_credits(cls.tenant,100,"compensation",event_key="project-test:initial")
        cls.project=Project.objects.create(tenant=cls.tenant,name="客片甲",category="maternity",client_name="陈女士",
            shoot_date=date(2026,11,1),delivery_date=date(2026,11,8),created_by=cls.owner)
        cls.otherproject=Project.objects.create(tenant=cls.foreign,name="私有乙",category="maternity",created_by=cls.other)
        cls.asset=Asset.objects.create(tenant=cls.tenant,project=cls.project,uploaded_by=cls.owner,filename="甲原片.jpg",
            original="test/original.jpg",working="test/working.jpg",thumbnail="test/thumb.jpg",
            stored_bytes=2048,width=128,height=192,mime_type="image/jpeg")
        cls.otherasset=Asset.objects.create(tenant=cls.foreign,project=cls.otherproject,uploaded_by=cls.other,filename="乙原片.jpg",
            original="foreign/original.jpg",thumbnail="foreign/thumb.jpg",width=128,height=192,mime_type="image/jpeg")
        cls.template=RecipeTemplate.objects.get(category="maternity",tier="standard",style_key="cream")
    def setUp(self):
        self.client.force_login(self.owner)
        self.client.get("/api/bootstrap")
    def post(self,path,data):
        return self.client.post(path,json.dumps(data),content_type="application/json")
    def patch(self,path,data):
        return self.client.patch(path,json.dumps(data),content_type="application/json")
    def job(self,**kwargs):
        fields=dict(tenant=self.tenant,project=self.project,asset=self.asset,created_by=self.owner,template=self.template,
            status="succeeded",review_status="approved",credits=5,output="test/output.png",
            idempotency_key=str(uuid.uuid4()),recipe_snapshot={"model":"gpt-image-2.5","estimated_cost_cents":"50"})
        fields.update(kwargs)
        return Job.objects.create(**fields)
    def payload(self):
        return {"asset_ids":[str(self.asset.pk)],"project_id":str(self.project.pk),"template_id":str(self.template.pk),
            "custom_prompt":"","options":{},"max_credits":5,"idempotency_key":str(uuid.uuid4())}
    def test_public_brand_and_model_keep_internal_route(self):
        boot=self.client.get("/api/bootstrap").json()
        self.assertEqual(boot["settings"]["brand_name"],BRAND_NAME)
        self.assertEqual(boot["settings"]["model"],PUBLIC_MODEL_NAME)
        quote=self.post("/api/jobs/quote",self.payload())
        self.assertEqual(quote.status_code,200,quote.content)
        self.assertEqual(quote.json()["recipe_summary"]["model"],PUBLIC_MODEL_NAME)
        j=self.job()
        result=self.client.get(f"/api/jobs/{j.pk}").json()["job"]
        self.assertEqual(result["model_statement"],PUBLIC_MODEL_STATEMENT)
        self.assertEqual(result["recipe_snapshot"]["model"],PUBLIC_MODEL_NAME)
        self.assertNotIn("gpt-image",json.dumps(result))
        j.refresh_from_db()
        self.assertEqual(j.recipe_snapshot["model"],"gpt-image-2.5")
        self.client.force_login(self.staff)
        settings=self.client.get("/api/admin/settings").json()
        actual=settings.get("settings",settings)
        self.assertEqual(actual["model"],ProviderSetting.objects.get(pk=1).model)
        self.assertEqual(actual["public_model"],PUBLIC_MODEL_NAME)
    def test_dashboard_is_scoped_and_counts_real_progress(self):
        self.job()
        self.job(status="processing",review_status="pending",output="")
        self.job(status="succeeded",review_status="pending")
        self.job(status="succeeded",review_status="pending",deleted_at=timezone.now())
        foreign_job=Job.objects.create(tenant=self.foreign,project=self.otherproject,asset=self.otherasset,
            created_by=self.other,status="failed",credits=1,idempotency_key=str(uuid.uuid4()))
        response=self.client.get("/api/dashboard")
        self.assertEqual(response.status_code,200,response.content)
        data=response.json()
        self.assertEqual(data["summary"]["projects"],1)
        self.assertEqual(data["summary"]["processing"],1)
        self.assertEqual(data["summary"]["pending_review"],1)
        self.assertEqual(data["summary"]["approved"],1)
        self.assertEqual(data["summary"]["failed"],0)
        self.assertEqual(data["summary"]["storage_used_bytes"],2048)
        self.assertNotIn(str(foreign_job.pk),json.dumps(data))
        p=data["recent_projects"][0]
        self.assertEqual(p["client_name"],"陈女士")
        self.assertEqual(p["approved_count"],1)
        self.assertEqual(p["pending_review_count"],1)
        self.assertEqual(p["active_job_count"],1)
        self.assertIn(str(self.asset.pk),p["cover_url"])
    def test_finance_dashboard_has_no_photo_or_client_records(self):
        self.job()
        self.client.force_login(self.finance)
        result=self.client.get("/api/dashboard")
        self.assertEqual(result.status_code,200,result.content)
        data=result.json()
        self.assertEqual(data["recent_projects"],[])
        self.assertEqual(data["recent_jobs"],[])
        self.assertNotIn("陈女士",json.dumps(data,ensure_ascii=False))
        self.assertEqual(self.client.get("/api/projects").status_code,403)
    def test_project_dates_and_cross_tenant_edit_are_validated(self):
        response=self.post("/api/projects",{"name":"交期项目","category":"maternity","client_name":"王先生",
            "shoot_date":"2026-11-12","delivery_date":"2026-11-13"})
        self.assertEqual(response.status_code,200,response.content)
        pk=response.json()["project"]["id"]
        bad=self.patch(f"/api/projects/{pk}",{"delivery_date":"2026-11-10"})
        self.assertEqual(bad.status_code,400)
        self.assertEqual(Project.objects.get(pk=pk).delivery_date,date(2026,11,13))
        self.assertEqual(self.patch(f"/api/projects/{pk}",{"shoot_date":"2026-99-01"}).status_code,400)
        self.assertEqual(self.patch(f"/api/projects/{pk}",{"category":"wedding"}).status_code,400)
        self.assertEqual(self.patch(f"/api/projects/{self.otherproject.pk}",{"client_name":"越权"}).status_code,404)
    def test_delivery_requires_review_and_cleared_inflight_tasks(self):
        url=f"/api/projects/{self.project.pk}"
        self.assertEqual(self.patch(url,{"status":"delivered"}).json()["error"]["code"],"project_no_delivery")
        approved=self.job()
        active=self.job(status="unknown",review_status="pending",output="")
        self.assertEqual(self.patch(url,{"status":"ready"}).json()["error"]["code"],"project_busy")
        active.status="failed";active.save(update_fields=["status"])
        pending=self.job(review_status="pending")
        self.assertEqual(self.patch(url,{"status":"ready"}).json()["error"]["code"],"project_review_pending")
        pending.review_status="rejected";pending.save(update_fields=["review_status"])
        self.assertEqual(self.patch(url,{"status":"ready"}).status_code,200)
        self.assertEqual(self.patch(url,{"status":"delivered"}).status_code,200)
        self.assertEqual(self.post(f"/api/jobs/{approved.pk}/review",{"status":"rework","note":"客户追加调整"}).status_code,200)
        self.project.refresh_from_db()
        self.assertEqual(self.project.status,"active")
    def test_new_generation_reopens_delivered_project_without_duplicate_charge(self):
        self.job()
        self.project.status="delivered";self.project.save(update_fields=["status"])
        payload=self.payload()
        first=self.post("/api/jobs",payload)
        self.assertEqual(first.status_code,200,first.content)
        self.project.refresh_from_db()
        self.assertEqual(self.project.status,"active")
        balance=Wallet.objects.get(tenant=self.tenant).available
        self.assertEqual(self.post("/api/jobs",payload).status_code,200)
        self.assertEqual(Wallet.objects.get(tenant=self.tenant).available,balance)
    def test_archive_and_restore_do_not_cross_tenants(self):
        url=f"/api/projects/{self.project.pk}"
        self.assertEqual(self.client.delete(url).status_code,200)
        self.assertEqual(self.client.get("/api/projects").json()["projects"],[])
        archived=self.client.get("/api/projects",{"archived":"true"}).json()["projects"]
        self.assertEqual([p["id"] for p in archived],[str(self.project.pk)])
        self.assertEqual(self.patch(url,{"archived":False}).status_code,200)
        self.assertEqual(len(self.client.get("/api/projects").json()["projects"]),1)
        self.assertEqual(self.client.get("/api/projects",{"archived":"nonsense"}).status_code,400)

    def test_invalid_category_types_are_client_errors(self):
        for category in ([],{},True,123):
            with self.subTest(category=category):
                response=self.post("/api/projects",{"name":"格式检查","category":category})
                self.assertEqual(response.status_code,400,response.content)
    def test_deleting_last_delivery_result_reopens_only_ready_project(self):
        self.job()
        self.project.status="ready";self.project.save(update_fields=["status"])
        response=self.client.delete(f"/api/assets/{self.asset.pk}")
        self.assertEqual(response.status_code,200,response.content)
        self.project.refresh_from_db()
        self.assertEqual(self.project.status,"active")
        self.assertEqual(self.client.get("/api/dashboard").json()["summary"]["ready_projects"],0)
    def test_retention_reopens_ready_but_preserves_completed_delivery_history(self):
        from .storage import tombstone_asset
        self.job()
        self.project.status="ready";self.project.save(update_fields=["status"])
        self.assertTrue(tombstone_asset(self.asset.pk,reason="test retention"))
        self.project.refresh_from_db()
        self.assertEqual(self.project.status,"active")
        self.project.status="delivered";self.project.save(update_fields=["status"])
        tombstone_asset(self.asset.pk,reason="test repeat cleanup")
        self.project.refresh_from_db()
        self.assertEqual(self.project.status,"delivered")
