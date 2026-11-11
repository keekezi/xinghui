import io
import json
import sys
import tempfile
import uuid
from datetime import timedelta
from pathlib import Path
from unittest.mock import patch

from PIL import Image
from django.contrib.auth import get_user_model
from django.core.files.base import ContentFile
from django.core.management import call_command
from django.db import connection
from django.test import LiveServerTestCase, override_settings
from django.urls import include, path
from django.utils import timezone
from .management.commands.prepare_media_restore import quarantine_media
from .models import Asset, Job, Project, Tenant, TenantMember, UploadSession, Wallet
from .seed import seed_catalog

with patch.object(sys,"path",[str(Path(__file__).resolve().parents[2]/"scripts"),*sys.path]):
    from desktop_assistant import selection_indices
    from desktop_api import ApiError, DesktopClient, verify_handoff, verified_origin

urlpatterns=[path("api/v1/",include("studio.desktop_urls")),path("api/",include("studio.urls"))]


@override_settings(ROOT_URLCONF=__name__, PASSWORD_HASHERS=["django.contrib.auth.hashers.MD5PasswordHasher"])
class DesktopHTTPTests(LiveServerTestCase):
    def setUp(self):
        directory=tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root=Path(directory.name)
        self.enterContext(self.settings(MEDIA_ROOT=self.root,PRIVATE_STORAGE_ROOT=self.root,RUNTIME_DIR=self.root))
        seed_catalog()
        self.user=get_user_model().objects.create_user("desktop@example.test",password="test-only-123")
        self.shop=Tenant.objects.create(name="桌面试验",owner=self.user)
        TenantMember.objects.create(tenant=self.shop,user=self.user,role="owner")
        self.project=Project.objects.create(tenant=self.shop,created_by=self.user,name="试片")
        self.client_api=self.login()

    def login(self):
        api=DesktopClient(self.live_server_url)
        profile=api.login("desktop@example.test","test-only-123")
        self.assertEqual(profile["active_tenant"]["id"],str(self.shop.pk))
        self.addCleanup(api.close)
        return api

    def image_path(self):
        photo=self.root/"synthetic.jpg"
        Image.new("RGB",(128,128),"maroon").save(photo)
        return photo

    def test_desktop_disconnect_then_print_handoff(self):
        photo=self.image_path()
        with photo.open("ab") as f:
            f.write(bytes(4*1024*1024))
        api=self.client_api
        original=api.request
        def interrupt(route,*args,**kwargs):
            if route.endswith("/parts/1"): raise ApiError("模拟断网")
            return original(route,*args,**kwargs)
        with patch.object(api,"request",side_effect=interrupt), self.assertRaises(ApiError):
            api.upload(str(self.project.pk),photo)
        self.assertEqual(list(UploadSession.objects.get().parts),["0"])
        # A completely new in-memory login resolves the old session by authorized fingerprint.
        api=self.login()
        with patch.object(api,"request",wraps=api.request) as requests:
            asset_id=api.upload(str(self.project.pk),photo)
        self.assertFalse(any(call.args[0].endswith("/parts/0") for call in requests.call_args_list))
        self.assertEqual(api.upload(str(self.project.pk),photo),asset_id)
        asset=Asset.objects.get(pk=asset_id)
        job=Job.objects.create(tenant=self.shop,project=self.project,asset=asset,created_by=self.user,
              status="succeeded",review_status="approved",credits=0,idempotency_key="desktop-fixture",
              output_width=128,output_height=128)
        buf=io.BytesIO()
        Image.new("RGB",(128,128),"green").save(buf,"PNG")
        job.output.save("candidate.png",ContentFile(buf.getvalue()))
        rows=api.approved(str(self.project.pk))
        selection=self.root/"selected.json"
        selection.write_text(json.dumps({"schema":"xinghui.selection/v1","project_id":str(self.project.pk),
                                        "job_ids":[str(job.pk)]}),"utf-8")
        self.assertEqual(selection_indices(selection,str(self.project.pk),rows),[0])
        handoff=api.handoff(str(self.project.pk),rows,self.root)
        self.assertEqual(verify_handoff(handoff),1)
        with (handoff/"photos.zip").open("ab") as altered: altered.write(b"changed")
        with self.assertRaises(ValueError): verify_handoff(handoff)
        self.assertEqual(Wallet.objects.get(tenant=self.shop).consumed,0)

    def test_new_deadlines_legacy_and_quarantine(self):
        api=self.client_api
        self.assertEqual(api.request("/privacy/retention")["days"],7)
        api.request("/privacy/retention","PATCH",{"days":2})
        photo=self.image_path()
        ident=api.upload(str(self.project.pk),photo)
        asset=Asset.objects.get(pk=ident)
        self.assertAlmostEqual((asset.media_expires_at-asset.created_at).total_seconds(),2*86400,delta=5)
        api.request("/privacy/retention","PATCH",{"days":1})
        self.assertEqual(Asset.objects.get(pk=ident).media_expires_at,asset.media_expires_at)
        active=Asset.objects.create(tenant=self.shop,project=self.project,uploaded_by=self.user,filename="历史.jpg")
        Asset.objects.filter(pk=asset.pk).update(media_expires_at=timezone.now()-timedelta(minutes=1))
        job=Job.objects.create(tenant=self.shop, project=self.project, asset=asset, created_by=self.user,
            status="succeeded", review_status="approved", output="expired-result.png", credits=0,
            idempotency_key="expired-result-fixture")
        self.client.force_login(self.user)
        self.assertEqual(self.client.get(f"/api/media/assets/{asset.pk}/original").status_code,404)
        self.assertEqual(self.client.get(f"/api/media/jobs/{job.pk}/output").status_code,404)
        self.assertEqual(self.client.get(f"/api/jobs/{job.pk}/download").status_code,404)
        self.assertEqual(self.client.get(f"/api/jobs/{job.pk}?history=1").status_code,404)
        self.assertNotIn(str(asset.pk),[a["id"] for a in self.client.get("/api/assets").json()["assets"]])
        self.assertEqual(api.approved(str(self.project.pk)),[])
        self.assertEqual(self.client.post("/api/export",{"job_ids":[str(job.pk)]},content_type="application/json").status_code,410)
        self.assertEqual(self.client.post("/api/retouch/preview",{"asset_id":str(asset.pk),"project_id":str(self.project.pk)},
                                        content_type="application/json").status_code,404)
        call_command("purge_expired_assets",stdout=io.StringIO())
        self.assertFalse(Path(asset.original.path).exists())
        active.refresh_from_db()
        self.assertIsNone(active.deleted_at)
        quarantine_media()
        active.refresh_from_db()
        self.assertIsNotNone(active.deleted_at)
        self.assertEqual(Wallet.objects.get(tenant=self.shop).consumed,0)
        # Restore quarantine invalidated cookies. Clean up locally without an authenticated logout.
        api.csrf=""

    def test_origin_rejects_credential_forwarding(self):
        for url in ("http://image.fatesage.cn","https://other.example","https://image.fatesage.cn@other.example",
                    "https://image.fatesage.cn/elsewhere"):
            with self.assertRaises(ValueError): verified_origin(url)

    def test_previous_release_can_insert_tenant_without_new_column(self):
        pk=uuid.uuid4()
        quote=connection.ops.quote_name
        columns=[f.column for f in Tenant._meta.local_fields if f.name not in {"id","new_photo_days"}]
        names=",".join(map(quote,columns))
        with connection.cursor() as cur:
            table=quote(Tenant._meta.db_table)
            cur.execute(f"INSERT INTO {table} (id,{names}) SELECT %s,{names} FROM {table} WHERE id=%s",
                        [Tenant._meta.pk.get_db_prep_value(key,connection) for key in [pk,self.shop.pk]])
        self.assertEqual(Tenant.objects.get(pk=pk).new_photo_days,7)
