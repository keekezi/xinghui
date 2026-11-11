from pathlib import Path
from uuid import UUID
from django.conf import settings
from django.db import transaction
from django.db.models import OuterRef, Subquery
from django.http import FileResponse,Http404
from django.utils import timezone
from .models import *
from .helpers import *
from .serializers import *
from .recipes import compile_recipe,canonical_hash,normalized_options,recipe_matches_snapshot
from .branding import BRAND_NAME
from .billing import ensure_wallet,reserve_job,release_job
from .views_assets import check_storage
from .delivery_export import delivery_archive, export_specs

def validated_request(request,data):
    tenant=request.tenant
    asset_ids=data.get("asset_ids")
    if not isinstance(asset_ids,list) or not 1<=len(asset_ids)<=20: raise ApiError("asset_count","每次选择1—20张照片")
    ids=[str(i) for i in asset_ids]
    if len(set(ids))!=len(ids): raise ApiError("duplicate_assets","同一批次不能重复选择照片")
    assets=list(Asset.objects.select_related("project").filter(pk__in=ids,tenant=tenant,deleted_at=None,project__archived=False))
    if any(a.media_expires_at and a.media_expires_at<=timezone.now() for a in assets):
        raise ApiError("photo_expired","照片保存期限已到，请重新上传",410)
    if len(assets)!=len(ids): raise ApiError("invalid_assets","照片不存在、已归档或无权访问",404)
    project_ids={a.project_id for a in assets}
    if len(project_ids)!=1: raise ApiError("different_projects","一次任务只能使用同一项目的照片")
    project=assets[0].project
    if data.get("project_id") and str(project.pk)!=str(data["project_id"]): raise ApiError("project_mismatch","项目与照片不一致")
    template=RecipeTemplate.objects.get(pk=data.get("template_id"),status="published")
    if template.category!=project.category: raise ApiError("category_mismatch","配方分类应与项目一致")
    recipe=compile_recipe(template,data.get("custom_prompt",""),data.get("options",{}),tenant)
    parent=None
    if data.get("parent_job_id"):
        if len(assets)!=1: raise ApiError("rework_single","返工一次处理一张照片")
        parent=Job.objects.get(pk=data["parent_job_id"],tenant=tenant,asset=assets[0],status="succeeded",review_status="approved",deleted_at=None)
        if not parent.output: raise ApiError("parent_output_missing","上一版本结果不可用")
    if recipe["options"].get("region"):
        r=recipe["options"]["region"]
        for a in assets:
            width,height=(parent.output_width,parent.output_height) if parent and parent.output_width and parent.output_height else (a.width,a.height)
            if width*r["width"]<64 or height*r["height"]<64: raise ApiError("region_small","修饰区域至少需要64×64像素")
    return tenant,assets,project,template,recipe,parent
def batch_assets(data,tenant,assets,project,recipe,required=False):
    if "batch_mode" in data:
        if data["batch_mode"] != "direct" or data.get("sample_job_id"):
            raise ApiError("invalid_batch_mode","直接批量与样片复用需分别提交")
        return assets, None
    sample=None
    if data.get("sample_job_id"):
        sample=Job.objects.get(pk=data["sample_job_id"],tenant=tenant,project=project,status="succeeded",review_status="approved",deleted_at=None,asset__deleted_at=None)
        if sample.error_code=="cloud_quality_fallback":
            raise ApiError("sample_fallback","回退底图不能作为云端批量修图的样片")
        if not sample.output: raise ApiError("sample_output_missing","样片结果不可用，请重新确认样片")
        if not recipe_matches_snapshot(sample.recipe_snapshot,recipe): raise ApiError("sample_mismatch","样片与当前配方不同，请重新确认样片")
        assets=[a for a in assets if a.pk!=sample.asset_id]
    elif len(assets)>1 and required:
        raise ApiError("sample_required","请先完成并批准一张同配方样片")
    return assets,sample
@api(["POST"],roles=OPERATOR_ROLES)
def job_quote(request):
    data=body(request);tenant,assets,project,template,recipe,parent=validated_request(request,data)
    original_count=len(assets)
    assets,sample=batch_assets(data,tenant,assets,project,recipe)
    return {"per_image_credits":recipe["credits"],"total_credits":recipe["credits"]*len(assets),"count":len(assets),"reused_count":original_count-len(assets),"available":ensure_wallet(tenant).available,"sample_required":original_count>1 and sample is None and data.get("batch_mode")!="direct","recipe_summary":public_recipe(recipe),"model_ready":bool(settings.IMAGE_API_KEY)}
@api(["GET","POST"],roles=PHOTO_ROLES)
def jobs(request):
    tenant=request.tenant
    if request.method=="GET":
        rows=Job.objects.select_related("asset","tenant").filter(live_media("asset__"),tenant=tenant,deleted_at=None,asset__deleted_at=None)
        if request.GET.get("project_id"): rows=rows.filter(project_id=request.GET["project_id"])
        if request.GET.get("status"): rows=rows.filter(status=request.GET["status"])
        if request.GET.get("operational")=="1":
            rows=rows.filter(project__archived=False)
        if request.GET.get("review") in ("pending","approved","rework","rejected"):
            rows=rows.filter(status="succeeded",review_status=request.GET["review"])
        if request.GET.get("attention")=="1":
            rows=rows.filter(status__in=["unknown","failed"])
        return {"jobs":[job_data(j) for j in rows.order_by("-created_at")[:500]]}
    if request.studio_member.role not in OPERATOR_ROLES: raise ApiError("permission_denied","当前角色不能提交修图",403)
    if not settings.IMAGE_API_KEY: raise ApiError("model_unconfigured","图像服务尚未配置，请联系管理员",503)
    data=body(request)
    key=text(data.get("idempotency_key"),"提交标识",120,True)
    if len(key)<8: raise ApiError("invalid_key","提交标识无效")
    request_fields = {k:data.get(k) for k in ("asset_ids","project_id","template_id","custom_prompt","options","sample_job_id","parent_job_id","max_credits")}
    # Preserve the fingerprints saved by clients before direct batches were supported.
    if "batch_mode" in data:
        request_fields["batch_mode"] = data["batch_mode"]
    request_hash=canonical_hash(request_fields)
    prefix=canonical_hash({"tenant":str(tenant.pk),"key":key})
    existing=list(Job.objects.select_related("asset","tenant").filter(tenant=tenant,idempotency_key__startswith=prefix+":"))
    if existing:
        if any(j.recipe_snapshot.get("request_hash")!=request_hash for j in existing): raise ApiError("idempotency_conflict","同一提交标识不能用于不同的修图要求",409)
        return {"jobs":[job_data(j) for j in existing],"batch_id":uid(existing[0].batch_id)}
    tenant,assets,project,template,recipe,parent=validated_request(request,data)
    max_credits=integer(data.get("max_credits"),"本批预算",0,2000000)
    assets,sample=batch_assets(data,tenant,assets,project,recipe,required=True)
    total=recipe["credits"]*len(assets)
    if total>max_credits: raise ApiError("budget_exceeded","报价超过你确认的批次预算")
    if not assets: return {"jobs":[job_data(sample)],"batch_id":uid(sample.batch_id),"reused_sample":True}
    if Attempt.objects.filter(dispatched_at__date=timezone.localdate()).count()>=settings.IMAGE_DAILY_CALL_LIMIT:
        raise ApiError("daily_limit","平台今日模型调用已达到保护上限，请联系管理员",429)
    recipe["request_hash"]=request_hash
    created=[]
    with transaction.atomic():
        locked=Tenant.objects.select_for_update().get(pk=tenant.pk)
        Wallet.objects.select_for_update().get(tenant=locked)
        if not locked.is_active: raise ApiError("tenant_inactive","影楼服务已暂停",403)
        concurrent=list(Job.objects.select_related("asset","tenant").filter(tenant=locked,idempotency_key__startswith=prefix+":"))
        if concurrent:
            if any(j.recipe_snapshot.get("request_hash")!=request_hash for j in concurrent): raise ApiError("idempotency_conflict","同一提交标识不能用于不同的修图要求",409)
            return {"jobs":[job_data(j) for j in concurrent],"batch_id":uid(concurrent[0].batch_id)}
        if Job.objects.filter(tenant=locked,status__in=["queued","processing","unknown"],deleted_at=None).count()+len(assets)>100:
            raise ApiError("queue_limit","该影楼已有较多待处理照片，请先完成现有任务")
        if not Project.objects.filter(pk=project.pk,tenant=locked,archived=False).exists(): raise ApiError("project_unavailable","项目已归档，请重新选择",409)
        if Asset.objects.filter(pk__in=[a.pk for a in assets],tenant=locked,project=project,deleted_at=None).count()!=len(assets):
            raise ApiError("asset_unavailable","所选照片已经删除，请刷新后重新选择",409)
        if parent and not Job.objects.filter(pk=parent.pk,tenant=locked,status="succeeded",review_status="approved",deleted_at=None,asset__deleted_at=None).exists():
            raise ApiError("parent_unavailable","返工底图状态已变更，请重新确认",409)
        if sample and not Job.objects.filter(pk=sample.pk,tenant=locked,status="succeeded",review_status="approved",deleted_at=None,asset__deleted_at=None).exists():
            raise ApiError("sample_unavailable","样片状态已变更，请重新确认",409)
        check_storage(locked,len(assets)*4*1024*1024)
        batch=Batch.objects.create(tenant=locked,project=project,created_by=request.user,max_credits=max_credits,recipe_snapshot=recipe,sample_job=sample)
        for a in assets:
            j=Job.objects.create(tenant=locked,project=project,asset=a,created_by=request.user,template=template,batch=batch,parent_job=parent,category=template.category,tier=template.tier,style_key=template.style_key,custom_prompt=recipe["custom_prompt"],prompt=recipe["prompt"],recipe_snapshot=recipe,options=recipe["options"],credits=recipe["credits"],estimated_cost_cents=recipe["estimated_cost_cents"],idempotency_key=prefix+":"+str(a.pk))
            reserve_job(j,actor=request.user);created.append(j)
        Project.objects.filter(pk=project.pk).exclude(status="active").update(status="active")
        audit(request,"job.submit",batch,locked,{"count":len(created),"credits":sum(j.credits for j in created)})
    return {"jobs":[job_data(j) for j in created],"batch_id":uid(batch.pk)}
@api(["GET"],roles=PHOTO_ROLES)
def job_detail(request,pk):
    job=Job.objects.select_related("asset","tenant").get(live_media("asset__"),pk=pk,tenant=request.tenant,deleted_at=None,asset__deleted_at=None)
    result={"job":job_data(job)}
    if request.GET.get("history") == "1":
        versions=Job.objects.filter(asset=job.asset,project=job.project_id,tenant=request.tenant,deleted_at=None)
        reviews=AuditEvent.objects.filter(tenant=request.tenant,action="job.review",object_id=str(job.pk))
        result.update(asset=asset_data(job.asset),
            versions=[{"id":str(v.pk),"parent_job_id":uid(v.parent_job_id),"created_at":iso(v.created_at),
                       "review_status":v.review_status,"status":v.status,"name":v.recipe_snapshot.get("style_name",v.style_key)}
                      for v in versions.order_by("-created_at")[:100]],
            reviews=[{"created_at":iso(e.created_at),"status":e.metadata.get("status"),"note":e.metadata.get("note","")}
                     for e in reviews.order_by("-created_at")[:30]])
    return result
@api(["POST"],roles=OPERATOR_ROLES)
def job_cancel(request,pk):
    with transaction.atomic():
        tenant=Tenant.objects.select_for_update().get(pk=request.tenant.pk)
        Wallet.objects.select_for_update().get(tenant=tenant)
        j=Job.objects.select_for_update().get(pk=pk,tenant=tenant,deleted_at=None)
        if j.status=="queued":
            j.status="cancelled";j.cancelled_at=timezone.now();j.finished_at=timezone.now();j.lease_token="";j.save()
            release_job(j,reason="用户取消待处理任务",actor=request.user)
        elif j.status in ("processing","unknown"):
            j.cancelled_at=timezone.now();j.save(update_fields=["cancelled_at"])
        elif j.status not in ("cancelled","failed"): raise ApiError("cannot_cancel","任务已完成，请在审片中处理")
        audit(request,"job.cancel",j,tenant,{"state":j.status})
    return {"job":job_data(j)}
def next_review_job_id(reviewed, handled=()):
    others = Job.objects.filter(
        live_media("asset__"), tenant_id=reviewed.tenant_id, project_id=reviewed.project_id,
        deleted_at=None, asset__deleted_at=None,
    ).exclude(asset_id=reviewed.asset_id)
    if handled:
        others = others.exclude(asset_id__in=handled)
    completed = others.filter(status="succeeded").exclude(output="")
    # Keep the newest finished version per photo, including decisions already saved on it.
    latest = completed.filter(asset_id=OuterRef("asset_id")).order_by("-created_at", "-pk")
    pending = completed.filter(pk=Subquery(latest.values("pk")[:1]), review_status="pending")
    pending = pending.order_by("created_at", "pk").values_list("pk", flat=True)
    if reviewed.batch_id:
        same_batch = pending.filter(batch_id=reviewed.batch_id).first()
        if same_batch:
            return same_batch
    next_id = pending.first()
    if next_id or not reviewed.batch_id:
        return next_id
    # The rest of this batch may still be rendering. Its detail view follows the real job.
    return others.filter(batch_id=reviewed.batch_id, status__in=["queued", "processing"],
                         cancelled_at=None).order_by("created_at", "pk").values_list("pk", flat=True).first()

@api(["POST"],roles=PHOTO_ROLES)
@transaction.atomic
def job_review(request,pk):
    Tenant.objects.select_for_update().get(pk=request.tenant.pk)
    data=body(request);state=data.get("status")
    if state not in ("approved","rework","rejected"): raise ApiError("review_invalid","审片状态无效")
    j=Job.objects.get(pk=pk,tenant=request.tenant,status="succeeded",deleted_at=None,asset__deleted_at=None)
    if j.error_code=="cloud_quality_fallback" and state=="approved":
        raise ApiError("fallback_review","回退底图没有可交付的云端修改，请选择返工或不采用",409)
    j.review_status=state;j.review_note=text(data.get("note"),"审片说明",1000);j.save(update_fields=["review_status","review_note"])
    if state!="approved": Project.objects.filter(pk=j.project_id).exclude(status="active").update(status="active")
    audit(request,"job.review",j,request.tenant,{"status":state,"note":j.review_note})
    result = {"job": job_data(j)}
    if state in ("approved", "rework") and data.get("continue_review") is True:
        raw = data.get("reviewed_asset_ids", [])
        if not isinstance(raw, list):
            raise ApiError("invalid_review_path", "审片记录格式无效")
        try:
            handled = {UUID(value) for value in raw if isinstance(value, str)}
        except ValueError:
            raise ApiError("invalid_review_path", "审片记录中的照片编号无效")
        next_id = next_review_job_id(j, handled)
        result["next_review_id"] = str(next_id) if next_id else None
    return result
@api(["GET"],roles=PHOTO_ROLES)
def job_download(request,pk):
    j=Job.objects.get(pk=pk,tenant=request.tenant,status="succeeded",deleted_at=None,asset__deleted_at=None)
    if j.asset.media_expires_at and j.asset.media_expires_at<=timezone.now(): raise Http404()
    if not j.output: raise Http404()
    label="-回退底图-" if j.error_code=="cloud_quality_fallback" else "-修图-"
    filename=Path(j.asset.filename).stem+label+str(j.pk)[:8]+Path(j.output.name).suffix
    try: return FileResponse(j.output.open("rb"),as_attachment=True,filename=filename)
    except OSError: raise Http404()
@api(["POST"],roles=PHOTO_ROLES)
def export_jobs(request):
    data=body(request)
    ids=data.get("job_ids")
    specs,watermark=export_specs(data)
    if not isinstance(ids,list) or not 1<=len(ids)<=100 or not all(isinstance(i,str) for i in ids) or len(ids)!=len(set(ids)): raise ApiError("export_count","一次导出1—100张已通过照片")
    rows=list(Job.objects.filter(pk__in=ids,tenant=request.tenant,status="succeeded",review_status="approved",deleted_at=None,asset__deleted_at=None).exclude(error_code="cloud_quality_fallback").select_related("asset"))
    if len(rows)!=len(ids): raise ApiError("export_invalid","只允许导出本影楼审片通过的结果",403)
    if any(j.asset.media_expires_at and j.asset.media_expires_at<=timezone.now() for j in rows):
        raise ApiError("photo_expired","所选照片的保存期限已到",410)
    by_id={str(j.pk):j for j in rows}
    if not all(i in by_id for i in ids): raise ApiError("export_invalid","照片编号无效",400)
    temp=delivery_archive([by_id[i] for i in ids],specs,watermark)
    try:
        audit(request,"job.export",tenant=request.tenant,metadata={"count":len(rows),"asset_ids":sorted({str(j.asset_id) for j in rows}),"variants":specs,"watermark":watermark})
    except Exception:
        temp.close()
        raise
    return FileResponse(temp,as_attachment=True,filename=f"{BRAND_NAME}-交付照片.zip",content_type="application/zip")
@api(["GET","POST"],roles=PHOTO_ROLES)
def saved_recipes(request):
    tenant=request.tenant
    if request.method=="GET": return {"recipes":[saved_recipe_data(r) for r in SavedRecipe.objects.filter(tenant=tenant).order_by("-created_at")[:200]]}
    if request.studio_member.role not in OPERATOR_ROLES: raise ApiError("permission_denied","当前角色不能保存配方",403)
    data=body(request);template=RecipeTemplate.objects.get(pk=data.get("template_id"),status="published")
    if SavedRecipe.objects.filter(tenant=tenant).count()>=200: raise ApiError("recipe_limit","最多保存200个私有配方")
    r=SavedRecipe.objects.create(tenant=tenant,user=request.user,name=text(data.get("name"),"配方名称",100,True),template=template,category=template.category,tier=template.tier,style_key=template.style_key,custom_prompt=text(data.get("custom_prompt"),"自定义要求",2000),options=normalized_options(data.get("options"),template.category))
    return {"recipe":saved_recipe_data(r)}
@api(["DELETE"],roles=OPERATOR_ROLES)
def saved_recipe_delete(request,pk):
    r=SavedRecipe.objects.get(pk=pk,tenant=request.tenant)
    if r.user_id!=request.user.pk and request.studio_member.role not in MANAGER_ROLES: raise ApiError("permission_denied","只能删除自己保存的配方",403)
    r.delete();return {"ok":True}
