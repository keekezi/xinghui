import base64
import io
import tempfile
from pathlib import Path

from django.contrib.auth import get_user_model
from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import TransactionTestCase, override_settings
from django.urls import include, path
from PIL import Image

from .models import ProviderSetting, SavedRecipe, StudioTone, Tenant, TenantMember, Wallet, Project, UploadSession, Asset
from django.utils import timezone
from datetime import timedelta
import uuid


urlpatterns = [path("api/", include("studio.styleops_urls"))]


def photo(red):
    image = Image.new("RGB",(80,64),(red,100,110))
    image.paste((red+20,120,130),(40,0,80,64))
    buffer = io.BytesIO()
    image.save(buffer, "PNG")
    return SimpleUploadedFile("sample.png", buffer.getvalue())


@override_settings(ROOT_URLCONF=__name__)
class StudioStyleTests(TransactionTestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = Path(root.name)
        self.enterContext(self.settings(RUNTIME_DIR=self.root, FRONTEND_DIST=self.root))
        samples = self.root / "examples"
        samples.mkdir()
        with Image.open(photo(80)) as image:
            image.save(samples/"family.jpg", "JPEG")
        self.owner = get_user_model().objects.create_user("head-owner")
        self.head = self.shop("总部", self.owner)
        self.branch = self.shop("门店", self.owner)
        self.other_owner = get_user_model().objects.create_user("third")
        self.other = self.shop("其他影楼", self.other_owner)
        self.client.force_login(self.owner)
        self.switch(self.head)

    def shop(self,name,owner):
        tenant = Tenant.objects.create(name=name, owner=owner)
        TenantMember.objects.create(user=owner,tenant=tenant,role="owner")
        return tenant

    def switch(self,tenant):
        session = self.client.session
        session["tenant_id"] = str(tenant.pk)
        session.save()

    def learn(self, **changes):
        fields={"name":"试样暖调","authorized":"yes","before":photo(80),"after":photo(100),**changes}
        return self.client.post("/api/styleops/learn", fields)

    def distribute(self, action, target=None, **extras):
        return self.client.post("/api/styleops/distribute", {
            "action":action,"target_id":str((target or self.branch).pk),**extras},content_type="application/json")

    def test_authorization_learning_true_pixels_and_no_charges(self):
        self.assertEqual(self.learn(authorized="no").status_code,400)
        self.assertFalse(StudioTone.objects.exists())
        response = self.learn()
        self.assertEqual(response.status_code,200,response.content)
        style = response.json()["style"]
        self.assertEqual(style["parameters"]["offsets"],[20,0,0])
        self.assertEqual(self.learn().json()["style"]["id"],style["id"])
        fields={"style_id":style["id"],"action":"preview","strength":100}
        preview = self.client.post("/api/styleops/render",fields)
        self.assertEqual(preview.status_code,200,preview.content)
        with Image.open(io.BytesIO(base64.b64decode(preview.json()["after"].split(",")[1]))) as output:
            self.assertEqual(output.size,(80,64))
        self.assertEqual(self.client.post("/api/styleops/render",{**fields,"file":photo(50)}).status_code,400)
        result=self.client.post("/api/styleops/render",{**fields,"action":"export","file":photo(50),"authorized":"yes"})
        try:
            with Image.open(io.BytesIO(b"".join(result.streaming_content))) as png:
                self.assertEqual((png.format,png.size,png.getpixel((0,0))),("PNG",(80,64),(70,100,110)))
        finally:
            result.close()
        self.assertFalse(SavedRecipe.objects.exists())
        self.assertEqual(Wallet.objects.get(tenant=self.head).consumed,0)

    def test_link_and_both_owners_required_and_no_cross_tenant_photo_or_duplicate(self):
        style = self.learn().json()["style"]
        targets = self.client.get("/api/styleops").json()["targets"]
        self.assertEqual([r["id"] for r in targets],[str(self.branch.pk)])
        self.assertEqual(self.distribute("send",style_id=style["id"]).status_code,409)
        self.assertEqual(self.distribute("link",self.other).status_code,403)
        self.assertEqual(self.distribute("link").status_code,200)
        for _ in range(2):
            self.assertEqual(self.distribute("send",style_id=style["id"]).status_code,200)
        self.assertEqual(StudioTone.objects.filter(tenant=self.branch).count(),1)
        self.assertEqual(self.distribute("unlink").status_code,200)
        self.assertEqual(self.distribute("send",style_id=style["id"]).status_code,409)
        self.switch(self.branch)
        branch_style=self.client.get("/api/styleops").json()["styles"][0]
        self.assertNotEqual(branch_style["id"],style["id"])
        self.assertEqual(branch_style["parameters"],style["parameters"])
        self.assertEqual(self.client.post("/api/styleops/render",{"style_id":style["id"]}).status_code,404)
        self.client.force_login(self.other_owner)
        self.assertEqual(self.client.get("/api/styleops").json()["styles"],[])

    def test_owner_transfer_invalidates_existing_link(self):
        style = self.learn().json()["style"]
        self.assertEqual(self.distribute("link").status_code,200)
        self.branch.owner=self.other_owner
        self.branch.save(update_fields=["owner"])
        self.assertEqual(self.distribute("send",style_id=style["id"]).status_code,403)
        self.assertFalse(StudioTone.objects.filter(tenant=self.branch).exists())

    def test_pilot_quota_idempotence_versions_and_rollback(self):
        ProviderSetting.objects.get_or_create(pk=1)
        url="/api/styleops/branches"
        project=Project.objects.create(tenant=self.head,created_by=self.owner,name="预约空间")
        Asset.objects.create(tenant=self.head,project=project,uploaded_by=self.owner,stored_bytes=10*1024**2)
        UploadSession.objects.create(tenant=self.head,project=project,user=self.owner,request_key=uuid.uuid4(),
                 byte_size=1,reserved_bytes=20*1024**2,expires_at=timezone.now()+timedelta(hours=1))
        def branch(size):
            return self.client.post(url,{"name":"新分店","storage_mb":size},content_type="application/json")
        self.assertEqual(branch(1000).status_code,409)
        info=branch(32).json();self.assertTrue(info["created"])
        self.assertFalse(branch(32).json()["created"])
        store=Tenant.objects.get(pk=info["id"])
        self.assertEqual((self.head.storage_quota_mb(),store.storage_quota_mb()),(992,32))
        wallet=Wallet.objects.get(tenant=store)
        self.assertEqual((wallet.available,wallet.consumed,wallet.reserved),(0,0,0))
        tone=self.learn().json()["style"]
        endpoint="/api/styleops/"+tone["id"]+"/versions"
        self.assertEqual(self.distribute("send",store,style_id=tone["id"],expected_version=1).status_code,200)
        params={"contrast":1.1,"offsets":[3,2,1]}
        update={"action":"update","expected_version":1,"parameters":params}
        result=self.client.post(endpoint,update,content_type="application/json").json()
        self.assertEqual(result["style"]["version"],2)
        self.assertEqual(self.client.post(endpoint,update,content_type="application/json").status_code,409)
        self.assertEqual(self.distribute("send",store,style_id=tone["id"],expected_version=1).status_code,409)
        self.assertEqual(self.distribute("send",store,style_id=tone["id"],expected_version=2).status_code,200)
        copy=StudioTone.objects.get(tenant=store)
        self.assertEqual(copy.parameters,params)
        self.switch(store)
        self.assertEqual(self.client.get(endpoint).status_code,404)
        response=self.client.post(f"/api/styleops/{copy.pk}/versions",
            {"action":"rollback","expected_version":2,"version":1},content_type="application/json")
        self.assertEqual(response.json()["style"]["parameters"],tone["parameters"])
        self.assertEqual(response.json()["style"]["version"],3)
        self.head.storage_limit_mb=12;self.head.save()
        self.assertEqual(self.head.storage_quota_mb()+store.storage_quota_mb(),12)

    def test_self_service_opening_rate_and_owner_only(self):
        ProviderSetting.objects.get_or_create(pk=1)
        def create(name):
            return self.client.post("/api/styleops/branches",{"name":name,"storage_mb":8},content_type="application/json")
        self.assertTrue(create("分店一").json()["created"])
        self.assertTrue(create("分店二").json()["created"])
        self.assertEqual(create("分店三").status_code,429)
        self.assertEqual(self.head.storage_quota_mb(),1008)
        operator=get_user_model().objects.create_user("operator-only")
        self.head.seat_limit=3;self.head.save()
        TenantMember.objects.create(tenant=self.head,user=operator,role="operator")
        self.client.force_login(operator)
        self.assertEqual(create("不能代开").status_code,403)
