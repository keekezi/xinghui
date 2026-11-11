"""从授权成对样片提取有界影调参数。门店分发只复制名称和参数。"""
import base64
import io
import math
import tempfile
import uuid
from contextlib import contextmanager, ExitStack
from datetime import timedelta
from pathlib import Path

from django.conf import settings
from django.db import transaction
from django.db.models import Max, Sum
from django.utils import timezone
from django.contrib.auth import get_user_model
from django.http import FileResponse
from django.urls import path
from PIL import Image, ImageOps, ImageStat, UnidentifiedImageError

from .helpers import MANAGER_ROLES, OPERATOR_ROLES, PHOTO_ROLES, ApiError, api, audit, body, integer, text
from .models import StudioBranchAllocation, StudioDistribution, StudioTone, StudioToneRevision, Tenant, TenantMember, Wallet, ProviderSetting, AuditEvent, UploadSession
from .recipes import canonical_hash
from .retouch_urls import available_memory, source as project_source
from .views_assets import storage_used, upload_decode_slot

DEMO = {"id":"demo","name":"暖调样片","parameters":{"offsets":[10, 3, -7],"contrast":1.04}}


def public(tone):
    sequence=getattr(tone,"version_number",None)
    if sequence is None:
        sequence=tone.revisions.aggregate(n=Max("sequence"))["n"] or 1
    return {"id":str(tone.pk),"name":tone.name,"parameters":tone.parameters,"version":sequence}


@api(["DELETE"],roles=MANAGER_ROLES)
@transaction.atomic
def remove(request,pk):
    tenant=Tenant.objects.select_for_update().get(pk=request.tenant.pk)
    tone=StudioTone.objects.get(pk=pk,tenant=tenant)
    audit(request,"style.delete",tone,tenant)
    tone.delete()
    return {"ok":True}


@contextmanager
def decode_slot():
    if not upload_decode_slot.acquire(blocking=False):
        raise ApiError("style_busy","图片处理繁忙，请稍后重试",429)
    try:
        yield
    finally:
        upload_decode_slot.release()


@contextmanager
def picture(file, edge):
    try:
        if getattr(file, "size", 0) > settings.IMAGE_MAX_BYTES:
            raise ApiError("file_size","单张照片超过 50MB")
        with Image.open(file) as source:
            if source.format not in ("JPEG", "WEBP", "PNG") or source.width*source.height > settings.IMAGE_MAX_PIXELS:
                raise ApiError("image_format","请选择 6000 万像素以内的 JPEG、PNG 或 WebP")
            if min(source.size) < 16:
                raise ApiError("image_size","样片短边至少 16 像素")
            if edge:
                source.draft("RGB",(edge, edge))
            if source.width*source.height*(6 if edge else 13) + 64*1024**2 > available_memory():
                raise ApiError("style_memory","内存不足，请缩小样片后重试",503)
            if edge:
                source.thumbnail((edge, edge),Image.Resampling.LANCZOS)
            ImageOps.exif_transpose(source,in_place=True)
            with source.convert("RGB") as rgb:
                yield rgb
    except (UnidentifiedImageError, Image.DecompressionBombError, ValueError, OSError) as exc:
        raise ApiError("style_image","无法读取或处理这张照片") from exc


def statistics(file):
    with picture(file, 192) as image:
        return (image.size, ImageStat.Stat(image).mean, ImageStat.Stat(image.convert("L")).stddev[0])


def learn_parameters(before, after):
    (sw, sh), src, sdev = statistics(before)
    (tw, th), dst, tdev = statistics(after)
    if abs((sw/sh)/(tw/th)-1) > .03:
        raise ApiError("sample_pair","修前修后样片的画幅不一致，请选同一照片的两个版本")
    contrast = round(max(.75,min(1.25,tdev/sdev)),3) if sdev >= 2 else 1.0
    offsets = [round(max(-35,min(35,b - (a - 128)*contrast - 128))) for a,b in zip(src,dst)]
    return {"contrast":contrast,"offsets":offsets}


def apply_tone(image, parameters, strength):
    ratio = strength/100
    contrast = 1 + (parameters["contrast"]-1)*ratio
    table = [max(0,min(255,round((i-128)*contrast + 128 + offset*ratio)))
             for offset in parameters["offsets"] for i in range(256)]
    return image.point(table)


def preview_url(image):
    buffer = io.BytesIO()
    image.save(buffer,"JPEG",quality=90)
    return "data:image/jpeg;base64," + base64.b64encode(buffer.getvalue()).decode("ascii")


def owned_stores(user):
    return Tenant.objects.filter(owner=user,is_active=True,members__user=user,members__role="owner")


def transferable_mb(tenant):
    native=tenant.storage_limit_mb-(tenant.storage_grants.aggregate(amount=Sum("megabytes"))["amount"] or 0)
    reserved=UploadSession.objects.filter(tenant=tenant,expires_at__gt=timezone.now()).aggregate(amount=Sum("reserved_bytes"))["amount"] or 0
    free_bytes=tenant.storage_quota_mb()*1024**2-storage_used(tenant)-reserved
    return max(0,min(native,free_bytes//1024**2))


@api(["GET"],roles=PHOTO_ROLES)
def catalog(request):
    mine = owned_stores(request.user)
    targets = []
    can_open=mine.filter(pk=request.tenant.pk).exists()
    if can_open:
        linked = set(StudioDistribution.objects.filter(source=request.tenant).values_list("target_id",flat=True))
        amounts=dict(request.tenant.storage_grants.values_list("target_id","megabytes"))
        targets = [{"id":str(t.pk),"name":t.name,"linked":t.pk in linked,"allocated_mb":amounts.get(t.pk,0)}
                   for t in mine.exclude(pk=request.tenant.pk).order_by("name")]
    tones=StudioTone.objects.filter(tenant=request.tenant).annotate(version_number=Max("revisions__sequence"))
    return {"demo":DEMO,"styles":[public(s) for s in tones.order_by("-created_at")],"can_open_branch":can_open,
            "transferable_mb":transferable_mb(request.tenant) if can_open else 0,"targets":targets}


def save_tone(tenant, lineage, name, parameters, from_version=None):
    prior = StudioTone.objects.filter(tenant=tenant,lineage=lineage).first()
    if prior:
        if from_version:
            latest=revision_head(prior)
            if (prior.parameters!=parameters or latest.source_version!=from_version or latest.reason!="received"):
                commit_version(prior,latest,parameters,"received",from_version)
        return prior
    if StudioTone.objects.filter(tenant=tenant).count() >= 200:
        raise ApiError("style_limit","门店调色预设已达 200 套",409)
    tone=StudioTone.objects.create(tenant=tenant,lineage=lineage,name=name,parameters=parameters)
    StudioToneRevision.objects.create(tone=tone,sequence=1,parameters=parameters,reason="received" if from_version else "learned",source_version=from_version)
    return tone


def revision_head(tone):
    latest=tone.revisions.order_by("-sequence").first()
    if latest: return latest
    # Existing immutable presets become v1 before the first change.
    return StudioToneRevision.objects.create(tone=tone,sequence=1,parameters=tone.parameters,reason="existing")


def commit_version(tone,latest,parameters,reason,source_version=None):
    sequence=latest.sequence+1
    StudioToneRevision.objects.create(tone=tone,sequence=sequence,parameters=parameters,reason=reason,source_version=source_version)
    tone.parameters=parameters
    tone.save(update_fields=["parameters"])
    tone.version_number=sequence


def checked_parameters(data):
    if not isinstance(data,dict) or set(data)!={"offsets","contrast"}:
        raise ApiError("style_parameters","请填写 RGB 偏移和对比度")
    offsets,contrast=data["offsets"],data["contrast"]
    if not isinstance(offsets,list) or len(offsets)!=3 or any(type(x) is not int or not -35<=x<=35 for x in offsets):
        raise ApiError("style_parameters","每个通道偏移应为 -35 到 35 的整数")
    if type(contrast) not in (float,int) or not math.isfinite(contrast) or not .75<=contrast<=1.25:
        raise ApiError("style_parameters","对比度应在 0.75 到 1.25 之间")
    return {"offsets":offsets,"contrast":round(contrast,3)}


@api(["GET","POST"],roles=PHOTO_ROLES)
def versions(request,pk):
    if request.method=="GET":
        tone=StudioTone.objects.get(pk=pk,tenant=request.tenant)
        page=integer(request.GET.get("page",1),"页码",1,1000000)
        rows=tone.revisions.order_by("-sequence")
        total=rows.count()
        history=list(rows.values("sequence","reason","source_version","parameters")[(page-1)*20:page*20])
        if not total and page==1: history=[{"sequence":1,"reason":"existing","source_version":None,"parameters":tone.parameters}]
        return {"revisions":history,"total":total or 1}
    if request.studio_member.role not in MANAGER_ROLES: raise ApiError("style_permission","需门店管理员权限",403)
    data=body(request)
    with transaction.atomic():
        Tenant.objects.select_for_update().get(pk=request.tenant.pk,is_active=True)
        tone=StudioTone.objects.select_for_update().get(pk=pk,tenant=request.tenant)
        latest=revision_head(tone)
        expected=integer(data.get("expected_version"),"当前版本",1,2147483647)
        if latest.sequence!=expected: raise ApiError("style_changed","预设已更新，请刷新并核对版本",409)
        if data.get("action")=="update":
            params=checked_parameters(data.get("parameters"));origin=None
        elif data.get("action")=="rollback":
            origin=integer(data.get("version"),"恢复版本",1,latest.sequence)
            params=tone.revisions.get(sequence=origin).parameters
        else: raise ApiError("style_action","版本操作无效")
        if params!=tone.parameters:
            commit_version(tone,latest,params,data["action"],origin)
            audit(request,"style."+data["action"],tone,request.tenant,{"version":tone.version_number,"from_version":origin})
        return {"style":public(tone)}


@api(["POST"],roles=("owner",))
@transaction.atomic
def open_branch(request):
    data=body(request)
    name=text(data.get("name"),"分店名称",120,True)
    amount=integer(data.get("storage_mb"),"划拨空间",1,10_000_000)
    owner=get_user_model().objects.select_for_update().get(pk=request.user.pk,is_active=True)
    source=owned_stores(owner).select_for_update().get(pk=request.tenant.pk)
    if name.casefold()==source.name.casefold(): raise ApiError("branch_name","分店名称需要与当前门店区分")
    existing=owned_stores(owner).filter(name__iexact=name).first()
    if existing:
        return {"id":str(existing.pk),"created":False}
    if StudioBranchAllocation.objects.filter(target__owner=owner).count()>=8:
        raise ApiError("branch_limit","每个店长账号最多自助开设 8 家试点分店",409)
    if AuditEvent.objects.filter(actor=owner,action="branch.open",created_at__gte=timezone.now()-timedelta(hours=1)).count()>=2:
        raise ApiError("branch_rate","每个账号每小时最多开设两家试点分店，请稍后再试",429)
    if amount>transferable_mb(source):
        raise ApiError("branch_space","总部可划拨空间不足，需预留已有照片和在途上传空间",409)
    # Pilot workspaces do not inherit paid entitlements or a second registration trial.
    setting=ProviderSetting.objects.get(pk=1)
    branch=Tenant.objects.create(owner=owner,name=name,plan_code="pilot",seat_limit=1,storage_limit_mb=0,
                                 recharge_rate=setting.default_recharge_rate)
    TenantMember.objects.create(user=owner,tenant=branch,role="owner")
    Wallet.objects.create(tenant=branch)
    StudioDistribution.objects.create(source=source,target=branch)
    StudioBranchAllocation.objects.create(source=source,target=branch,megabytes=amount)
    audit(request,"branch.open",branch,source,{"credits":0,"allocated_mb":amount})
    return {"id":str(branch.pk),"created":True}


@api(["POST"],roles=OPERATOR_ROLES)
def learn(request):
    if request.POST.get("authorized") != "yes":
        raise ApiError("sample_consent","请先确认两张样片均已获授权")
    name = text(request.POST.get("name"),"预设名称",100,True)
    before, after = request.FILES.get("before"), request.FILES.get("after")
    if not before or not after:
        raise ApiError("sample_pair","请分别选择修前和修后样片")
    with decode_slot():
        params = learn_parameters(before,after)
    with transaction.atomic():
        tenant = Tenant.objects.select_for_update().get(pk=request.tenant.pk,is_active=True)
        lineage = uuid.uuid5(tenant.pk,canonical_hash([name,params]))
        tone = save_tone(tenant,lineage,name,params)
        audit(request,"style.learn",tone,tenant,{"sample_rights_confirmed":True,"method":"rgb_statistics_v1"})
    return {"style":public(tone)}


@api(["POST"],roles=PHOTO_ROLES)
def render(request):
    style_id = request.POST.get("style_id")
    tone = DEMO if style_id == "demo" else public(StudioTone.objects.get(pk=style_id,tenant=request.tenant))
    strength = integer(request.POST.get("strength",100),"应用强度",0,100)
    action = request.POST.get("action","preview")
    if action not in ("preview","export"):
        raise ApiError("style_action","操作无效")
    upload = request.FILES.get("file")
    # Fixed packaged synthetic example. No arbitrary server paths or URLs.
    sample = upload or (Path(settings.FRONTEND_DIST)/"examples"/"family.jpg")
    if upload and request.POST.get("authorized") != "yes":
        raise ApiError("sample_consent","请确认已获授权处理试样")
    with ExitStack() as stack:
        if request.POST.get("asset_id"):
            if upload:
                raise ApiError("style_source","项目照片与本机文件只能选择一项")
            _,_,field=project_source(request.tenant,request.POST)
            sample=stack.enter_context(field.open("rb"))
        stack.enter_context(decode_slot())
        src=stack.enter_context(picture(sample,960 if action=="preview" else None))
        with apply_tone(src,tone["parameters"],strength) as result:
            if action == "preview":
                return {"before":preview_url(src),"after":preview_url(result),"width":src.width,"height":src.height}
            png = tempfile.TemporaryFile(dir=settings.RUNTIME_DIR)
            try:
                result.info.clear()
                result.save(png,"PNG",compress_level=2)
                png.seek(0)
                audit(request,"style.export",tenant=request.tenant,metadata={"style":style_id,"strength":strength})
                return FileResponse(png,as_attachment=True,filename="门店调色结果.png",content_type="image/png")
            except Exception:
                png.close()
                raise


@api(["POST"],roles=MANAGER_ROLES)
@transaction.atomic
def distribute(request):
    data = body(request)
    target_id = data.get("target_id")
    if str(target_id) == str(request.tenant.pk):
        raise ApiError("same_studio","请选择另一家门店")
    # Acquire the two ownership records in consistent order even for inverse links.
    stores = list(owned_stores(request.user).select_for_update().filter(
        pk__in=[request.tenant.pk,target_id]).order_by("pk"))
    if len(stores) != 2:
        raise ApiError("distribution_denied","需要同时拥有两家有效门店的所有者权限",403)
    target = next(store for store in stores if store.pk != request.tenant.pk)
    links = StudioDistribution.objects.filter(source=request.tenant,target=target)
    action = data.get("action")
    if action == "link":
        StudioDistribution.objects.get_or_create(source=request.tenant,target=target)
    elif action == "unlink":
        links.delete()
    elif action == "send":
        if not links.exists():
            raise ApiError("link_required","请先建立门店下发关系",409)
        tone = StudioTone.objects.get(tenant=request.tenant,pk=data.get("style_id"))
        version=revision_head(tone).sequence
        if "expected_version" in data and data["expected_version"]!=version:
            raise ApiError("style_changed","总部预设已更新，请核对后下发",409)
        copy = save_tone(target,tone.lineage,tone.name,tone.parameters,from_version=version)
        audit(request,"style.received",copy,target,{"source_tenant":str(request.tenant.pk),"source_version":version})
    else:
        raise ApiError("distribution_action","操作无效")
    audit(request,"style."+action,tenant=request.tenant,metadata={"target_tenant":str(target.pk)})
    return {"ok":True}


urlpatterns = [path("styleops",catalog),path("styleops/learn",learn),path("styleops/render",render),
               path("styleops/<uuid:pk>",remove),
               path("styleops/<uuid:pk>/versions",versions),path("styleops/branches",open_branch),
               path("styleops/distribute",distribute)]
