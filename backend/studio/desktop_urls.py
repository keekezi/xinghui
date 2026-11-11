"""桌面和选片系统的 V1 契约。只公开经过租户及角色校验的必要接口。"""
from django.urls import include, path
from django.utils import timezone
from django.views.decorators.http import require_GET
from . import views_assets, views_auth, views_jobs, views_uploads
from django.db import transaction
from django.db.models import Q
from .helpers import ApiError, MANAGER_ROLES, OPERATOR_ROLES, api, audit, body, integer, text
from .models import Asset, Project, Tenant, UploadSession


@api(["GET"],roles=OPERATOR_ROLES)
def upload_lookup(request):
    project=Project.objects.get(pk=request.GET.get("project_id"),tenant=request.tenant,archived=False)
    base={"tenant":request.tenant,"project":project,"filename":text(request.GET.get("filename"),"文件名",200,True),
          "sha256":views_uploads.valid_digest(request.GET.get("sha256")),
          "byte_size":integer(request.GET.get("byte_size"),"字节数",1,50*1024*1024)}
    asset=Asset.objects.filter(Q(media_expires_at__isnull=True)|Q(media_expires_at__gt=timezone.now()),
        **base,uploaded_by=request.user,deleted_at=None).order_by("-created_at").first()
    if asset:
        return {"asset_id":str(asset.pk),"session":None}
    session=UploadSession.objects.filter(**base,user=request.user,asset__isnull=True,
        expires_at__gt=timezone.now()).order_by("-expires_at").first()
    return {"asset_id":None,"session":views_uploads.status(session) if session else None}


@api(["GET","PATCH"],roles=MANAGER_ROLES)
def retention(request):
    if request.method=="GET":
        return {"days":request.tenant.new_photo_days,"scope":"new_uploads"}
    days=integer(body(request).get("days"),"新照片保留天数",1,7)
    with transaction.atomic():
        tenant=Tenant.objects.select_for_update().get(pk=request.tenant.pk,is_active=True)
        tenant.new_photo_days=days
        tenant.save(update_fields=["new_photo_days"])
        audit(request,"tenant.photo_retention",tenant,tenant,{"days":days,"scope":"new_uploads"})
    return {"days":days,"scope":"new_uploads"}


urlpatterns=[
    path("bootstrap",views_auth.bootstrap),path("auth/login",views_auth.sign_in),path("auth/logout",views_auth.sign_out),
    path("tenant/switch",views_auth.tenant_switch),path("projects",require_GET(views_assets.projects)),
    path("upload-lookup",upload_lookup),path("",include("studio.upload_urls")),
    path("jobs",require_GET(views_jobs.jobs)),path("export",views_jobs.export_jobs),
    path("privacy/retention",retention),
]
