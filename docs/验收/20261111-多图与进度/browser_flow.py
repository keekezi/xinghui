"""Run the release browser smoke test against an isolated loopback Django application."""
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
from wsgiref.simple_server import make_server, WSGIRequestHandler

here = Path(__file__).resolve().parent
root = here.parents[2]
sys.path.insert(0, str(root / "backend"))
class Quiet(WSGIRequestHandler):
    def log_message(self, *args): pass

with tempfile.TemporaryDirectory(prefix="xinghui-browser-") as temporary:
    path = Path(temporary)
    os.environ.update(DJANGO_SETTINGS_MODULE="config.settings", PYTHON_DOTENV_DISABLED="1",
        DATABASE_URL="sqlite:///" + (path / "test.sqlite3").as_posix(),
        STUDIO_RUNTIME_DIR=temporary, DJANGO_SECRET_KEY="temporary-browser-fixture-only",
        IMAGE_API_KEY="offline-browser-fixture", LOCAL_PREVIEW="1", DJANGO_ALLOWED_HOSTS="127.0.0.1")
    import django
    django.setup()
    from django.core.management import call_command
    from django.core.wsgi import get_wsgi_application
    from django.contrib.auth import get_user_model
    from django.test import Client
    from django.core.files.base import ContentFile
    from django.core.files.uploadedfile import SimpleUploadedFile
    from django.db import connections
    from PIL import Image
    from studio.models import Job, Tenant, Project, TenantMember
    from studio.billing import grant_credits
    from studio.seed import seed_catalog
    from studio.views_assets import save_upload
    call_command("migrate", verbosity=0)
    seed_catalog()
    user = get_user_model().objects.create_user("local-ui-test")
    shop = Tenant.objects.create(name="测试影楼", owner=user)
    TenantMember.objects.create(user=user, tenant=shop, role="owner")
    grant_credits(shop, 100, "compensation", event_key="browser-fixture")
    project = Project.objects.create(tenant=shop, created_by=user, name="双图验收", category="portrait")
    for i, color in enumerate(("crimson", "teal", "gold")):
        buffer = io.BytesIO()
        Image.new("RGB", (150, 180), color).save(buffer, "PNG")
        asset = save_upload(SimpleUploadedFile(f"fixture-{i}.png", buffer.getvalue(), content_type="image/png"), project, user)
        job = Job.objects.create(project=project, tenant=shop, created_by=user, asset=asset,
            status="succeeded" if i < 2 else "processing", progress=100 if i < 2 else 15,
            review_status="pending", credits=5, idempotency_key=f"ui-{i}",category="portrait")
        if i < 2: job.output.save(f"candidate-{i}.png", ContentFile(buffer.getvalue()))
    client = Client()
    client.force_login(user)
    with make_server("127.0.0.1", 0, get_wsgi_application(), handler_class=Quiet) as server:
        def serve():
            try:
                server.serve_forever()
            finally:
                connections.close_all()
        thread = threading.Thread(target=serve)
        thread.start()
        try:
            run = subprocess.run(["node", str(here / "browser_flow.cjs")], cwd=root, text=True,
                input=json.dumps({"port":server.server_port, "project":str(project.pk),
                                  "session":client.cookies["sessionid"].value}), timeout=110)
            if run.returncode: raise SystemExit(run.returncode)
            assert Job.objects.filter(status="queued").count() == 2
            assert Job.objects.filter(review_status="approved").count() == 2
        finally:
            server.shutdown()
            thread.join()
            connections.close_all()
