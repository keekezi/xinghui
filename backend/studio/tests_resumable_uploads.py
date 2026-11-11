import hashlib
import io
import tempfile
import uuid
from datetime import timedelta
from pathlib import Path
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.core.management import call_command
from django.test import TestCase
from django.utils import timezone
from PIL import Image

from .models import Asset, Project, Tenant, TenantMember, UploadSession, Wallet
from .views_assets import upload_decode_slot
from .views_uploads import staging_path


class ResumableUploadsTests(TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.enterContext(self.settings(MEDIA_ROOT=temp.name, PRIVATE_STORAGE_ROOT=Path(temp.name)))
        self.user = get_user_model().objects.create_user(username="resumable")
        self.tenant = Tenant.objects.create(name="测试", owner=self.user)
        TenantMember.objects.create(tenant=self.tenant, user=self.user, role="owner")
        self.project = Project.objects.create(name="测试", tenant=self.tenant, created_by=self.user)
        self.client.force_login(self.user)
        encoded = io.BytesIO()
        Image.new("RGB", (128, 256), "green").save(encoded, "JPEG")
        self.raw = encoded.getvalue()
        self.key = str(uuid.uuid4())

    def create(self, **overrides):
        data = {"project_id": str(self.project.pk), "request_key": self.key, "filename": "照片.jpg",
                "byte_size": len(self.raw), "sha256": hashlib.sha256(self.raw).hexdigest(), **overrides}
        return self.client.post("/api/uploads", data, content_type="application/json")

    def start(self):
        result = self.create()
        self.assertEqual(result.status_code, 200, result.content)
        self.sid = result.json()["id"]
        self.url = "/api/uploads/" + self.sid

    def send(self, index, payload, digest=None):
        return self.client.put(self.url + f"/parts/{index}", payload, content_type="application/octet-stream",
                               HTTP_X_PART_SHA256=digest or hashlib.sha256(payload).hexdigest())

    def complete(self):
        return self.client.post(self.url + "/complete", {}, content_type="application/json")

    @patch("studio.views_uploads.PART_SIZE", 512)
    def test_resume_out_of_order_no_duplicate_and_source_identical(self):
        self.start()
        self.assertEqual(self.create().json()["id"], self.sid)
        self.assertEqual(self.create(filename="另一个文件.jpg").status_code, 409)
        parts = [self.raw[n:n+512] for n in range(0, len(self.raw), 512)]
        self.assertEqual(self.send(1, parts[1]).json()["received"], [1])
        self.assertEqual(self.client.get(self.url).json()["received"], [1])
        self.assertEqual(self.complete().status_code, 409)
        self.assertEqual(self.send(1, parts[1]).status_code, 200)
        self.assertEqual(self.send(1, b"x"*len(parts[1])).status_code, 409)
        for i, part in enumerate(parts):
            self.assertEqual(self.send(i, part).status_code, 200)
        with upload_decode_slot:
            self.assertEqual(self.complete().status_code, 429)
        with self.captureOnCommitCallbacks(execute=True):
            result = self.complete()
        self.assertEqual(result.status_code, 200, result.content)
        self.assertFalse(staging_path(self.sid).exists())
        self.assertEqual(self.complete().json(), result.json())
        self.assertEqual(self.client.get(self.url).json()["asset_id"], result.json()["asset"]["id"])
        asset = Asset.objects.get()
        with asset.original.open("rb") as original:
            self.assertEqual(original.read(), self.raw)
        self.assertEqual((asset.width, asset.height), (128, 256))
        self.assertEqual(Wallet.objects.get(tenant=self.tenant).reserved, 0)
        self.assertEqual(Wallet.objects.get(tenant=self.tenant).consumed, 0)

    def test_isolation_and_role_for_all_entrypoints(self):
        self.start()
        other = get_user_model().objects.create_user(username="elsewhere")
        other_tenant = Tenant.objects.create(name="另一家", owner=other)
        TenantMember.objects.create(tenant=other_tenant, user=other, role="owner")
        self.client.force_login(other)
        for result in (self.client.get(self.url), self.send(0, self.raw), self.complete(),
                       self.client.delete(self.url), self.create()):
            self.assertEqual(result.status_code, 404)
        # Another operator of the same studio cannot resume this user's session.
        TenantMember.objects.filter(user=other).delete()
        self.tenant.seat_limit = 4
        self.tenant.save()
        TenantMember.objects.create(tenant=self.tenant, user=other, role="operator")
        self.assertEqual(self.client.get(self.url).status_code, 404)
        self.client.force_login(self.user)
        TenantMember.objects.filter(user=self.user).update(role="reviewer")
        self.assertEqual(self.client.get(self.url).status_code, 403)

    def test_real_four_mib_chunk_avoids_json_body_limit(self):
        split = 4 * 1024 * 1024
        self.raw += bytes(split)
        self.start()
        self.assertEqual(self.send(0, self.raw[:split]).status_code, 200)
        self.assertEqual(self.send(1, self.raw[split:]).status_code, 200)
        self.assertEqual(self.complete().status_code, 200)
        self.assertEqual(Asset.objects.get().sha256, hashlib.sha256(self.raw).hexdigest())

    def test_reservation_digest_and_disk_capacity(self):
        self.tenant.storage_limit_mb = 1
        self.tenant.save()
        self.assertEqual(self.create(byte_size=900_000).status_code, 200)
        self.assertEqual(self.create(byte_size=200_000, request_key=str(uuid.uuid4())).status_code, 409)
        with patch("studio.views_uploads.shutil.disk_usage") as usage:
            usage.return_value.free = 1024
            self.assertEqual(self.create(request_key=str(uuid.uuid4())).status_code, 507)
        self.key = str(uuid.uuid4())
        self.start()
        self.assertEqual(self.send(0, self.raw, digest="0"*64).status_code, 400)
        self.assertEqual(self.send(0, self.raw[:-1]).status_code, 400)
        self.assertEqual(self.send(1, self.raw).status_code, 400)
        self.assertEqual(self.send(0, b"x"*len(self.raw)).status_code, 200)
        self.assertEqual(self.complete().status_code, 409)
        self.assertFalse(Asset.objects.exists())

    def test_expiry_and_cancellation_reclaim_bytes(self):
        self.start()
        self.assertEqual(self.send(0, self.raw).status_code, 200)
        UploadSession.objects.filter(pk=self.sid).update(expires_at=timezone.now()-timedelta(seconds=1))
        self.assertEqual(self.client.get(self.url).status_code, 410)
        call_command("purge_expired_uploads", stdout=io.StringIO())
        self.assertFalse(staging_path(self.sid).exists())
        self.assertFalse(UploadSession.objects.exists())
        self.key = str(uuid.uuid4())
        self.start()
        self.assertEqual(self.send(0, self.raw).status_code, 200)
        with self.captureOnCommitCallbacks(execute=True):
            self.assertEqual(self.client.delete(self.url).status_code, 200)
        self.assertFalse(staging_path(self.sid).exists())
        self.assertFalse(UploadSession.objects.exists())
