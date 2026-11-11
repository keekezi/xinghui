import io
import tempfile

from django.contrib.auth import get_user_model
from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import TestCase
from PIL import Image

from .models import Asset, Project, Tenant, TenantMember
from .views_assets import prepare_image, upload_decode_slot


def photo(image, fmt, **options):
    encoded = io.BytesIO()
    image.save(encoded, fmt, **options)
    return SimpleUploadedFile("test." + fmt.lower(), encoded.getvalue())


class UploadMemoryTests(TestCase):
    def test_transparency_and_exif_survive_preparation(self):
        image = Image.new("RGBA", (800, 128), (0, 0, 0, 0))
        image.paste((240, 30, 40, 255), (0, 0, 64, 128))
        exif = Image.Exif()
        exif[274] = 6
        upload = photo(image, "PNG", exif=exif)
        original = upload.read()
        upload.seek(0)
        raw, work, thumb, size, mime = prepare_image(upload)
        self.assertEqual((raw, size, mime), (original, (128, 800), "image/png"))
        with Image.open(io.BytesIO(work)) as working:
            self.assertEqual(working.size, size)
            self.assertLess(working.getpixel((64, 32))[1], 45)
            self.assertEqual(working.getpixel((64, 320)), (255, 255, 255))
        with Image.open(io.BytesIO(thumb)) as thumbnail:
            self.assertEqual(max(thumbnail.size), 640)

    def test_busy_request_never_saves_and_can_retry(self):
        user = get_user_model().objects.create_user(username="upload-test")
        tenant = Tenant.objects.create(name="上传测试", owner=user)
        TenantMember.objects.create(tenant=tenant, user=user, role="owner")
        project = Project.objects.create(name="照片", category="family", tenant=tenant, created_by=user)
        self.client.force_login(user)
        def send():
            return self.client.post("/api/assets", {
                "project_id": str(project.pk),
                "files": photo(Image.new("RGB", (128, 128)), "JPEG"),
            })
        with upload_decode_slot:
            busy = send()
        self.assertEqual(busy.status_code, 429)
        self.assertEqual(busy.json()["error"]["code"], "upload_busy")
        self.assertFalse(Asset.objects.exists())
        with tempfile.TemporaryDirectory() as directory, self.settings(MEDIA_ROOT=directory):
            result = send()
        self.assertEqual(result.status_code, 200, result.content)
        self.assertEqual(len(result.json()["assets"]), 1)
