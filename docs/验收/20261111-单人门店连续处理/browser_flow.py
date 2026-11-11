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
    from django.utils import timezone
    from PIL import Image
    from studio.models import Job, Tenant, Project, TenantMember, Batch, Order, MembershipPeriod
    from studio.billing import grant_credits
    from studio.seed import seed_catalog
    from studio.views_assets import save_upload
    call_command("migrate", verbosity=0)
    seed_catalog()
    user = get_user_model().objects.create_user("local-ui-test")
    owner = get_user_model().objects.create_user("fixture-owner")
    shop = Tenant.objects.create(name="测试影楼", owner=owner)
    TenantMember.objects.create(user=user, tenant=shop, role="operator")
    from datetime import timedelta
    order=Order.objects.create(tenant=shop,user=owner,number="fixture-order",kind="membership",amount_cents=100,credits=100,recharge_rate=4,idempotency_key="fixture-order",status="paid")
    MembershipPeriod.objects.create(tenant=shop,order=order,plan_code="fixture",starts_at=timezone.now()-timedelta(days=1),ends_at=timezone.now()+timedelta(days=1),credits=100,seats=2,concurrency=2,storage_mb=1024,status="scheduled",credits_granted_at=timezone.now())
    grant_credits(shop, 100, "compensation", event_key="browser-fixture")
    project = Project.objects.create(tenant=shop, created_by=user, name="双图验收", category="portrait")
    batch = Batch.objects.create(tenant=shop, project=project, created_by=user, max_credits=100)
    assets=[]
    for i, color in enumerate(("crimson", "teal")):
        buffer=io.BytesIO(); Image.new("RGB", (150,180), color).save(buffer,"PNG")
        assets.append((save_upload(SimpleUploadedFile(f"fixture-{i}.png",buffer.getvalue(),content_type="image/png"),project,user),buffer.getvalue()))
    jobs=[]
    for n,idx in enumerate((0,0,1)):
        asset,data=assets[idx]
        job=Job.objects.create(project=project,tenant=shop,created_by=user,asset=asset,batch=batch,status="succeeded",finished_at=timezone.now(),review_status="pending",credits=5,idempotency_key=f"ui-{n}",category="portrait")
        job.output.save(f"candidate-{n}.png",ContentFile(data)); jobs.append(job)
    client = Client()
    client.force_login(user)
    with make_server("127.0.0.1", 0, get_wsgi_application(), handler_class=Quiet) as server:
        from django.conf import settings
        settings.CSRF_TRUSTED_ORIGINS = [f"http://127.0.0.1:{server.server_port}"]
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
                                  "jobs":[str(j.pk) for j in jobs], "session":client.cookies["sessionid"].value}), timeout=110)
            if run.returncode: raise SystemExit(run.returncode)
            assert Job.objects.get(pk=jobs[0].pk).review_status == "approved"
            assert Job.objects.get(pk=jobs[1].pk).review_status == "approved"
            assert Job.objects.get(pk=jobs[2].pk).review_status == "rework"
        finally:
            server.shutdown()
            thread.join()
            connections.close_all()
