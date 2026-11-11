from unittest.mock import patch
from django.contrib.auth import get_user_model
from django.test import TestCase
from .models import Tenant, TenantMember
from .support_models import SupportTicket


class SupportWorkflowTests(TestCase):
    def setUp(self):
        self.users=[]
        for name in ("author","stranger","staff"):
            user=get_user_model().objects.create_user(name,is_staff=name=="staff")
            tenant=Tenant.objects.create(name=name,owner=user)
            TenantMember.objects.create(tenant=tenant,user=user,role="owner")
            self.users.append(user)
        self.client.force_login(self.users[0])

    def post(self,url,data):
        return self.client.post(url,data,content_type="application/json")

    def test_create_reply_close_and_scope(self):
        created=self.post("/api/support",{"subject":"アップロード","language":"ja","text":"再開方法を知りたい"})
        self.assertEqual(created.status_code,200)
        url="/api/support/"+created.json()["id"]
        self.client.force_login(self.users[1])
        self.assertEqual(self.client.get("/api/support").json()["tickets"],[])
        self.assertEqual(self.post(url,{"text":"cross"}).status_code,404)
        self.client.force_login(self.users[2])
        reply=self.post(url,{"text":"同じ元ファイルを選んでください。"})
        self.assertEqual(reply.status_code,200)
        self.assertTrue(reply.json()["discussion"][-1]["staff"])
        self.client.force_login(self.users[0])
        self.assertEqual(len(self.client.get("/api/support").json()["tickets"][0]["discussion"]),2)
        self.assertTrue(self.post(url,{"action":"close"}).json()["closed"])
        self.assertEqual(self.post(url,{"text":"again"}).status_code,409)
        self.assertEqual(SupportTicket.objects.count(),1)

    @patch("studio.text_assistant.parse_instruction",return_value=[{"tool":"skin","amount":20,"color":"#dadada"}])
    def test_instruction_requires_auth_and_only_passes_text(self,model):
        self.client.logout()
        self.assertEqual(self.post("/api/retouch/instruction",{"instruction":"肌を自然に"}).status_code,401)
        self.client.force_login(self.users[0])
        response=self.post("/api/retouch/instruction",{"instruction":"肌を自然に","asset_id":"not-used"})
        self.assertEqual(response.json()["suggestions"][0]["amount"],20)
        model.assert_called_once_with("肌を自然に")

    def test_finished_notifications_are_scoped_and_real(self):
        from django.utils import timezone
        from .models import Asset,Job,Project
        user=self.users[0]
        store=Tenant.objects.get(owner=user)
        project=Project.objects.create(tenant=store,name="测试通知",created_by=user)
        asset=Asset.objects.create(tenant=store,project=project,uploaded_by=user,filename="样片.jpg")
        job=Job.objects.create(tenant=store,project=project,asset=asset,created_by=user,
            idempotency_key="notices",credits=0,status="succeeded",finished_at=timezone.now())
        rows=self.client.get("/api/notifications").json()["items"]
        self.assertEqual([(v["job"],v["file"]) for v in rows],[(str(job.pk),"样片.jpg")])
        self.client.force_login(self.users[1])
        self.assertEqual(self.client.get("/api/notifications").json()["items"],[])
