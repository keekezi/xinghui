import io
import tempfile
import uuid
from PIL import Image
from django.contrib.auth import get_user_model
from django.core.files.base import ContentFile
from django.test import TransactionTestCase
from .models import Asset, AuditEvent, Job, Order, Project, Tenant, TenantMember
from .seed import seed_catalog


class OperationsTests(TransactionTestCase):
    def setUp(self):
        seed_catalog()
        self.owner=get_user_model().objects.create_user("manager")
        self.operator=get_user_model().objects.create_user("editor",first_name="值班修图师")
        self.finance=get_user_model().objects.create_user("finance")
        self.shop=Tenant.objects.create(owner=self.owner,name="本店",seat_limit=5)
        self.foreign=Tenant.objects.create(owner=self.finance,name="别店")
        self.manager=TenantMember.objects.create(user=self.owner,tenant=self.shop,role="owner")
        self.editor=TenantMember.objects.create(user=self.operator,tenant=self.shop,role="operator")
        self.bill=TenantMember.objects.create(user=self.finance,tenant=self.shop,role="billing")
        self.other=TenantMember.objects.create(user=self.finance,tenant=self.foreign,role="owner")
        self.client.force_login(self.owner)

    def submit(self, method, path, **data):
        return getattr(self.client,method)("/api/"+path,data,content_type="application/json")

    def test_assignment_archive_and_order_lookup(self):
        choices=self.client.get("/api/projects?assignees=1").json()["members"]
        self.assertEqual({m["id"] for m in choices},{str(self.editor.pk),str(self.manager.pk)})
        payload={"category":"family","name":"合照","order_reference":"ST-041"}
        for invalid in (self.bill,self.other):
            self.assertEqual(self.submit("post","projects",**payload,assignee_id=str(invalid.pk)).status_code,400)
        project=self.submit("post","projects",**payload,assignee_id=str(self.editor.pk)).json()["project"]
        route="projects/"+project["id"]
        self.assertEqual(self.client.get("/api/dashboard").json()["schedule"][0]["assignee_name"],"值班修图师")
        self.assertEqual(self.submit("patch",route,assignee_id=None).json()["project"]["assignee_id"],None)
        self.assertEqual(self.submit("patch",route,assignee_id=str(self.manager.pk)).json()["project"]["assignee_name"],"manager")
        self.assertEqual(self.client.delete("/api/"+route).status_code,200)
        self.assertFalse(self.client.get("/api/projects?q=ST-041").json()["projects"])
        self.assertEqual(self.client.get("/api/projects?archived=true&q=st-041").json()["projects"][0]["id"],project["id"])
        self.assertEqual(self.submit("patch",route,archived=False).json()["project"]["order_reference"],"ST-041")
        self.assertEqual(self.submit("patch",route,assignee_id=str(self.editor.pk)).status_code,200)
        self.assertEqual(self.submit("patch","team/"+str(self.editor.pk),role="billing").status_code,200)
        self.assertEqual(self.client.get("/api/dashboard").json()["schedule"][0]["assignee_id"],None)

    def test_duplicate_versions_and_downloads_are_one_delivered_photo(self):
        root=self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(self.settings(MEDIA_ROOT=root,RUNTIME_DIR=root))
        project=Project.objects.create(tenant=self.shop,created_by=self.owner,name="交付")
        asset=Asset.objects.create(tenant=self.shop,project=project,uploaded_by=self.owner,filename="a.jpg")
        buf=io.BytesIO();Image.new("RGB",(64,64),"green").save(buf,"JPEG")
        ids=[]
        for _ in range(2):
            job=Job.objects.create(tenant=self.shop,project=project,asset=asset,created_by=self.owner,
                idempotency_key=str(uuid.uuid4()),status="succeeded",review_status="approved",credits=0)
            job.output.save("image.jpg",ContentFile(buf.getvalue()))
            ids.append(str(job.pk))
        AuditEvent.objects.create(tenant=self.shop,actor=self.owner,action="job.export",metadata={"count":10})
        for keys in [ids,ids[:1]]:
            response=self.submit("post","export",job_ids=keys)
            self.assertEqual(response.status_code,200);response.close()
        self.assertEqual(self.client.get("/api/dashboard").json()["summary"]["exported_today"],1)
        project.archived=True;project.save()
        self.assertFalse(self.client.get("/api/jobs?review=approved&operational=1").json()["jobs"])
        self.assertEqual(len(self.client.get("/api/jobs?project_id="+str(project.pk)).json()["jobs"]),2)

    def test_finance_todo_limits_results_and_cannot_assign(self):
        for state in ("paid","pending"):
            Order.objects.create(tenant=self.shop,user=self.owner,number=str(uuid.uuid4()),status=state,
                                 kind="topup",amount_cents=100,credits=2,recharge_rate=2,idempotency_key=str(uuid.uuid4()))
        self.client.force_login(self.finance)
        session=self.client.session;session["tenant_id"]=str(self.shop.pk);session.save()
        self.assertEqual(self.client.get("/api/dashboard").json()["summary"]["pending_orders"],1)
        self.assertEqual([o["status"] for o in self.client.get("/api/wallet?order_status=pending").json()["orders"]],["pending"])
        self.assertEqual(self.client.get("/api/projects?assignees=1").status_code,403)
