import hashlib
import io
import mimetypes
import os
import uuid
import warnings
from threading import Lock
from pathlib import Path
from datetime import date, timedelta
from PIL import Image,ImageOps,ImageCms,UnidentifiedImageError
from django.conf import settings
from django.core.files.base import ContentFile
from django.db import transaction
from django.db.models import Sum
from django.http import FileResponse,Http404
from django.utils import timezone
from .models import *
from .helpers import *
from .serializers import *
from .billing import ensure_wallet,release_job
from .catalog import active_category_keys
from .storage import remove_private_files,refresh_ready_project

def storage_used(tenant):
    return (Asset.objects.filter(tenant=tenant,deleted_at=None).aggregate(total=Sum("stored_bytes"))["total"] or 0)+(Job.objects.filter(tenant=tenant,deleted_at=None).aggregate(total=Sum("output_bytes"))["total"] or 0)
def check_storage(tenant,extra=0):
    used=storage_used(tenant)
    reserved=UploadSession.objects.filter(tenant=tenant,expires_at__gt=timezone.now()).aggregate(total=Sum("reserved_bytes"))["total"] or 0
    if used+reserved+extra>tenant.storage_quota_mb()*1024*1024:
        raise ApiError("storage_limit","存储空间不足，请删除旧项目照片或调整套餐",409)
    return used
def project_dates(data,project=None):
    values={}
    for field,label in (("shoot_date","拍摄日期"),("delivery_date","交付日期")):
        if field not in data:
            values[field]=getattr(project,field,None)
            continue
        raw=data[field]
        if raw is None or raw=="":
            values[field]=None
            continue
        if not isinstance(raw,str) or len(raw)!=10:
            raise ApiError("date_invalid",label+"请使用YYYY-MM-DD格式")
        try:
            value=date.fromisoformat(raw)
            if value.isoformat()!=raw: raise ValueError()
        except ValueError: raise ApiError("date_invalid",label+"无效")
        values[field]=value
    if values["shoot_date"] and values["delivery_date"] and values["delivery_date"]<values["shoot_date"]:
        raise ApiError("date_order","交付日期不能早于拍摄日期")
    return values

def validate_project_stage(project,state):
    if state not in ("active","ready","delivered"):
        raise ApiError("project_status","项目阶段无效")
    if state=="active": return
    live=Job.objects.filter(project=project,deleted_at=None,asset__deleted_at=None)
    if live.filter(status__in=["queued","processing","unknown"]).exists():
        raise ApiError("project_busy","项目仍有在途任务，请完成后再标记交付",409)
    if live.filter(status="succeeded",review_status__in=["pending","rework"]).exists():
        raise ApiError("project_review_pending","请先完成全部结果的审片或将不采用的版本标为未采用",409)
    if not live.filter(status="succeeded",review_status="approved").exclude(output="").exists():
        raise ApiError("project_no_delivery","至少需要一张审片通过的结果才能标记交付",409)

def eligible_assignees(tenant):
    staff=TenantMember.objects.filter(tenant=tenant)
    seated=staff.exclude(role="owner").order_by("created_at","id").values("pk")[:max(0,tenant.seat_limit-1)]
    return staff.filter(Q(role="owner")|Q(pk__in=seated),role__in=PHOTO_ROLES,user__is_active=True).select_related("user")


def project_assignee(tenant, value):
    if value is None or value=="": return None
    member=eligible_assignees(tenant).filter(pk=value).first()
    if not member: raise ApiError("invalid_assignee","负责人须为本门店有客片权限的有效成员")
    return member


@api(["GET","POST"],roles=PHOTO_ROLES)
def projects(request):
    tenant=request.tenant
    if request.method=="GET":
        if request.GET.get("assignees")=="1":
            return {"members":[{"id":uid(m.pk),"name":m.user.first_name or m.user.username}
                               for m in eligible_assignees(tenant).order_by("created_at","id")]}
        rows=Project.objects.filter(tenant=tenant)
        term=text(request.GET.get("q",""),"项目搜索",200)
        if term:
            rows=rows.filter(Q(name__icontains=term)|Q(description__icontains=term)|Q(client_name__icontains=term)|
                             Q(order_reference__icontains=term)|Q(assignee__user__first_name__icontains=term)|
                             Q(assignee__user__username__icontains=term)|Q(category__icontains=term)|
                             Q(category__in=PhotoCategory.objects.filter(name__icontains=term).values("key")))
        if request.GET.get("overdue")=="1":
            rows=rows.filter(delivery_date__lt=timezone.localdate()).exclude(status="delivered")
        archive_filter=request.GET.get("archived","false")
        if archive_filter not in ("false","true","all"):
            raise ApiError("archive_filter","归档筛选无效")
        if archive_filter!="all": rows=rows.filter(archived=archive_filter=="true")
        return {"projects":[project_data(p) for p in with_project_stats(rows).order_by("-created_at")[:500]],
                "storage":{"used_bytes":storage_used(tenant),"limit_bytes":tenant.storage_quota_mb()*1024*1024}}
    return create_project(request)

@transaction.atomic
def create_project(request):
    if request.studio_member.role not in OPERATOR_ROLES: raise ApiError("permission_denied","当前角色不能创建项目",403)
    tenant=Tenant.objects.select_for_update().get(pk=request.tenant.pk,is_active=True)
    data=body(request);category=text(data.get("category","maternity"),"照片分类",40,True)
    if category not in active_category_keys(): raise ApiError("category_invalid","照片分类无效或已暂停")
    if data.get("status","active")!="active": raise ApiError("project_status","新项目从制作中开始")
    p=Project.objects.create(tenant=tenant,name=text(data.get("name"),"项目名称",120,True),category=category,
        description=text(data.get("description"),"项目说明",1000),client_name=text(data.get("client_name"),"客户名称",120),
        order_reference=text(data.get("order_reference"),"拍摄订单号",100),
        assignee=project_assignee(tenant,data.get("assignee_id")),**project_dates(data),created_by=request.user)
    audit(request,"project.create",p,tenant)
    return {"project":project_data(p)}

@api(["PATCH","DELETE"],roles=OPERATOR_ROLES)
@transaction.atomic
def project_detail(request,pk):
    Tenant.objects.select_for_update().get(pk=request.tenant.pk)
    p=Project.objects.get(pk=pk,tenant=request.tenant)
    if request.method=="DELETE":
        if Job.objects.filter(project=p,status__in=["queued","processing","unknown"],deleted_at=None).exists(): raise ApiError("project_busy","项目仍有在途任务，请先处理或取消")
        p.archived=True;p.save(update_fields=["archived"]);audit(request,"project.archive",p,request.tenant);return {"ok":True}
    data=body(request)
    if "category" in data and data["category"]!=p.category:
        raise ApiError("project_category_locked","项目品类创建后保持固定；其他品类请新建项目")
    if "name" in data: p.name=text(data["name"],"项目名称",120,True)
    if "description" in data: p.description=text(data["description"],"项目说明",1000)
    if "client_name" in data: p.client_name=text(data["client_name"],"客户名称",120)
    if "order_reference" in data: p.order_reference=text(data["order_reference"],"拍摄订单号",100)
    if "assignee_id" in data: p.assignee=project_assignee(request.tenant,data["assignee_id"])
    for field,value in project_dates(data,p).items(): setattr(p,field,value)
    if "status" in data:
        validate_project_stage(p,data["status"])
        p.status=data["status"]
    if "archived" in data:
        p.archived=boolean(data["archived"],"归档")
        if p.archived and Job.objects.filter(project=p,status__in=["queued","processing","unknown"],deleted_at=None).exists(): raise ApiError("project_busy","项目仍有在途任务，请先处理或取消")
    p.save();audit(request,"project.update",p,request.tenant,{"status":p.status,"archived":p.archived})
    return {"project":project_data(p)}

# The production Waitress instance shares its image memory budget across eight threads.
upload_decode_slot = Lock()


def working_rgb(image):
    if ("A" in image.getbands() or "transparency" in image.info):
        # Composite strips so a 60MP input does not need a third full-size RGBA buffer.
        background = Image.new("RGB", image.size, "white")
        rows = max(1, min(128, 512_000 // image.width))
        for top in range(0, image.height, rows):
            bounds = (0, top, image.width, min(top + rows, image.height))
            with image.crop(bounds) as strip, strip.convert("RGBA") as rgba:
                background.paste(rgba, (0, top), rgba)
        return background
    return image if image.mode == "RGB" else image.convert("RGB")


def prepare_image(upload):
    if upload.size>settings.IMAGE_MAX_BYTES: raise ApiError("file_too_large","单张照片不能超过50MB")
    raw=upload.read(settings.IMAGE_MAX_BYTES+1)
    if len(raw)>settings.IMAGE_MAX_BYTES: raise ApiError("file_too_large","单张照片不能超过50MB")
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error",Image.DecompressionBombWarning)
            image=Image.open(io.BytesIO(raw))
            if image.format not in ("JPEG","PNG","WEBP"): raise ApiError("format_invalid","仅支持JPEG、PNG和WebP")
            fmt=image.format
            if image.width*image.height>settings.IMAGE_MAX_PIXELS: raise ApiError("image_too_large","照片像素超过60MP")
            if min(image.size)<64: raise ApiError("image_too_small","照片边长至少64像素")
            image.load()
            ImageOps.exif_transpose(image, in_place=True)
            icc=image.info.get("icc_profile")
            if "A" in image.getbands() or "transparency" in image.info:
                flattened = working_rgb(image)
                image.close()
                image = flattened
            if icc:
                try:
                    converted=ImageCms.profileToProfile(image,ImageCms.ImageCmsProfile(io.BytesIO(icc)),ImageCms.createProfile("sRGB"),outputMode="RGB")
                except (ValueError,TypeError,ImageCms.PyCMSError):
                    converted=working_rgb(image)
            else:
                converted=working_rgb(image)
            if converted is not image:
                image.close()
            image=converted
            image.info.clear()
            work=io.BytesIO();image.save(work,"JPEG",quality=96,subsampling=0)
            size=image.size
            image.thumbnail((640,640))
            thumb=io.BytesIO();image.save(thumb,"JPEG",quality=85)
            image.close()
            return raw,work.getvalue(),thumb.getvalue(),size,{"JPEG":"image/jpeg","PNG":"image/png","WEBP":"image/webp"}[fmt]
    except ApiError: raise
    except (UnidentifiedImageError,OSError,ValueError,Image.DecompressionBombError,Image.DecompressionBombWarning):
        raise ApiError("invalid_image","照片无法解码，或图像尺寸不安全")
def save_upload(upload,project,user):
    raw,working,thumb,size,mime=prepare_image(upload)
    filename=Path(str(upload.name).replace(chr(92),"/")).name[:200]
    asset=Asset(tenant=project.tenant,project=project,uploaded_by=user,filename=filename,mime_type=mime,byte_size=len(raw),stored_bytes=len(raw)+len(working)+len(thumb),width=size[0],height=size[1],sha256=hashlib.sha256(raw).hexdigest())
    stored=[]
    try:
        with transaction.atomic():
            tenant=Tenant.objects.select_for_update().get(pk=project.tenant_id)
            if not tenant.is_active: raise ApiError("tenant_inactive","影楼已暂停",403)
            if not Project.objects.filter(pk=project.pk,tenant=tenant,archived=False).exists(): raise ApiError("project_unavailable","项目已经归档，请重新选择",409)
            check_storage(tenant,asset.stored_bytes)
            asset.media_expires_at=timezone.now()+timedelta(days=min(7,max(1,tenant.new_photo_days)))
            ext={"image/jpeg":"jpg","image/png":"png","image/webp":"webp"}[mime]
            asset.original.save("original."+ext,ContentFile(raw),save=False);stored.append(asset.original.name)
            asset.working.save("working.jpg",ContentFile(working),save=False);stored.append(asset.working.name)
            asset.thumbnail.save("thumbnail.jpg",ContentFile(thumb),save=False);stored.append(asset.thumbnail.name)
            asset.save()
            Project.objects.filter(pk=project.pk).exclude(status="active").update(status="active")
    except Exception:
        for name in stored: asset.original.storage.delete(name)
        raise
    return asset
@api(["GET","POST"],roles=PHOTO_ROLES)
def assets(request):
    tenant=request.tenant
    if request.method=="GET":
        rows=Asset.objects.filter(live_media(),tenant=tenant,deleted_at=None)
        if request.GET.get("project_id"): rows=rows.filter(project_id=request.GET["project_id"])
        if "archive_page" in request.GET:
            archived_project=Project.objects.get(pk=request.GET.get("project_id"),tenant=tenant,archived=True)
            rows=rows.filter(project=archived_project).order_by("-created_at","id")
            page=integer(request.GET["archive_page"],"页码",1,1000000)
            total=rows.count()
            return {"assets":[asset_data(a) for a in rows[(page-1)*30:page*30]],"total":total}
        return {"assets":[asset_data(a) for a in rows.order_by("-created_at")[:500]]}
    if request.studio_member.role not in OPERATOR_ROLES: raise ApiError("permission_denied","当前角色不能上传照片",403)
    project=Project.objects.get(pk=request.POST.get("project_id"),tenant=tenant,archived=False)
    uploads=request.FILES.getlist("files")
    if not uploads: raise ApiError("files_required","请选择照片")
    if len(uploads)>20: raise ApiError("too_many_files","每次最多上传20张照片")
    added=[];errors=[]
    if not upload_decode_slot.acquire(blocking=False):
        raise ApiError("upload_busy","服务器正在接收另一组照片，本次尚未保存，请稍后重试。",429)
    try:
        for upload in uploads:
            try:
                a=save_upload(upload,project,request.user);added.append(asset_data(a))
            except ApiError as e: errors.append({"filename":str(upload.name)[:200],"message":e.message})
    finally:
        upload_decode_slot.release()
    audit(request,"asset.upload",project,tenant,{"success":len(added),"failed":len(errors)})
    return {"assets":added,"errors":errors}
@api(["DELETE"],roles=OPERATOR_ROLES)
def asset_delete(request,pk):
    with transaction.atomic():
        tenant=Tenant.objects.select_for_update().get(pk=request.tenant.pk)
        Wallet.objects.select_for_update().get(tenant=tenant)
        asset=Asset.objects.select_for_update().get(pk=pk,tenant=tenant,deleted_at=None)
        jobs=list(Job.objects.select_for_update().filter(asset=asset,deleted_at=None))
        for job in jobs:
            job.deleted_at=timezone.now()
            if job.status in ("queued","processing","unknown"):
                job.status="cancelled";job.cancelled_at=timezone.now();job.finished_at=timezone.now()
                job.lease_token=""
                job.save()
                release_job(job,reason="用户删除照片",actor=request.user)
            else: job.save(update_fields=["deleted_at"])
        asset.deleted_at=timezone.now();asset.save(update_fields=["deleted_at"])
        refresh_ready_project(asset.project_id)
        audit(request,"asset.delete",asset,tenant,{"jobs":len(jobs)})
        files=[f for f in [asset.original,asset.working,asset.thumbnail]+[f for j in jobs for f in [j.output,j.output_thumbnail]] if f]
        names=[f.name for f in files]
        locations=[(str(j.tenant_id),str(j.pk)) for j in jobs]
        transaction.on_commit(lambda:remove_private_files(names,locations))
    return {"ok":True}
def media_permission(request,tenant):
    if request.user.is_staff:
        return
    member=TenantMember.objects.filter(tenant=tenant,user=request.user,tenant__is_active=True).first()
    if not member or member.role not in PHOTO_ROLES: raise Http404()
@api(["GET"])
def asset_media(request,pk,variant):
    a=Asset.objects.get(pk=pk,deleted_at=None);media_permission(request,a.tenant)
    if a.media_expires_at and a.media_expires_at<=timezone.now(): raise Http404()
    f=a.thumbnail if variant=="thumbnail" else a.original
    if not f: raise Http404()
    if request.user.is_staff and not TenantMember.objects.filter(tenant=a.tenant,user=request.user).exists():
        audit(request,"support.photo_view",a,a.tenant)
    try: return FileResponse(f.open("rb"),content_type="image/jpeg" if variant=="thumbnail" else a.mime_type)
    except (OSError,ValueError): raise Http404()
@api(["GET"])
def job_media(request,pk,variant):
    j=Job.objects.select_related("tenant","asset").get(pk=pk,status="succeeded",deleted_at=None,asset__deleted_at=None)
    media_permission(request,j.tenant)
    if j.asset.media_expires_at and j.asset.media_expires_at<=timezone.now(): raise Http404()
    f=j.output_thumbnail if variant=="thumbnail" and j.output_thumbnail else j.output
    if not f: raise Http404()
    if request.user.is_staff and not TenantMember.objects.filter(tenant=j.tenant,user=request.user).exists():
        audit(request,"support.result_view",j,j.tenant)
    try: return FileResponse(f.open("rb"),content_type=mimetypes.guess_type(f.name)[0] or "image/png")
    except (OSError,ValueError): raise Http404()
