from django.db.models import Count, IntegerField, OuterRef, Subquery, Value
from django.db.models.functions import Coalesce
from .models import Asset, Job, Project, TenantMember, Attempt, ProviderSetting, Reservation, Wallet, live_media
from .branding import BRAND_NAME, PUBLIC_MODEL_NAME, PUBLIC_MODEL_STATEMENT
def iso(value): return value.isoformat() if value else None
def public_recipe(value):
    allowed={"template_id","template_version","category","tier","style_key","style_name","name","custom_prompt","options","prompt","model","size","quality","credits","recipe_hash"}
    data={key:value[key] for key in allowed if key in value}
    data["model"]=PUBLIC_MODEL_NAME
    data["model_statement"]=PUBLIC_MODEL_STATEMENT
    return data
def uid(value): return str(value) if value is not None else None
def user_data(u): return {"id":u.pk,"email":u.email,"name":u.first_name or u.username,"is_staff":u.is_staff}
def tenant_data(t,role=None,admin=False):
    data={"id":uid(t.pk),"name":t.name,"new_photo_days":t.new_photo_days,"recharge_rate":str(t.recharge_rate),"plan_code":t.plan_code,"plan_expires_at":iso(t.plan_expires_at),"concurrency_limit":t.concurrency_limit,"seat_limit":t.seat_limit,"storage_limit_mb":t.storage_limit_mb if admin else t.storage_quota_mb(),"is_active":t.is_active,"role":role}
    if admin: data["api_cost_override_cents"]=str(t.api_cost_override_cents) if t.api_cost_override_cents is not None else None
    return data
def wallet_data(wallet): return {"available":wallet.available,"reserved":wallet.reserved,"consumed":wallet.consumed}
def with_project_stats(rows):
    # Correlated counts avoid a cartesian join between project assets and jobs.
    assets=Asset.objects.filter(live_media(),project_id=OuterRef("pk"),deleted_at=None)
    jobs=Job.objects.filter(live_media("asset__"),project_id=OuterRef("pk"),deleted_at=None,asset__deleted_at=None)
    def count_of(query):
        counted=query.order_by().values("project_id").annotate(total=Count("pk")).values("total")
        return Coalesce(Subquery(counted[:1],output_field=IntegerField()),Value(0))
    return rows.select_related("assignee__user").annotate(
        _asset_count=count_of(assets),
        _job_count=count_of(jobs),
        _approved_count=count_of(jobs.filter(status="succeeded",review_status="approved").exclude(output="")),
        _pending_review_count=count_of(jobs.filter(status="succeeded",review_status="pending")),
        _active_job_count=count_of(jobs.filter(status__in=["queued","processing","unknown"])),
        _cover_id=Subquery(assets.exclude(thumbnail="").order_by("created_at").values("pk")[:1]),
    )

def project_data(p):
    if not hasattr(p,"_asset_count"):
        p=with_project_stats(Project.objects.filter(pk=p.pk)).get()
    return {"id":uid(p.pk),"name":p.name,"category":p.category,"description":p.description,
            "client_name":p.client_name,"order_reference":p.order_reference,"assignee_id":uid(p.assignee_id),
            "assignee_name":(p.assignee.user.first_name or p.assignee.user.username) if p.assignee_id else "",
            "shoot_date":iso(p.shoot_date),"delivery_date":iso(p.delivery_date),
            "status":p.status,"archived":p.archived,
            "asset_count":p._asset_count,"job_count":p._job_count,
            "approved_count":p._approved_count,"pending_review_count":p._pending_review_count,
            "active_job_count":p._active_job_count,
            "cover_url":f"/api/media/assets/{p._cover_id}/thumbnail" if p._cover_id else None,
            "created_at":iso(p.created_at)}
def asset_data(a):
    return {"id":uid(a.pk),"project_id":uid(a.project_id),"filename":a.filename,"width":a.width,"height":a.height,"byte_size":a.byte_size,"url":f"/api/media/assets/{a.pk}/original","thumbnail_url":f"/api/media/assets/{a.pk}/thumbnail","created_at":iso(a.created_at)}
def template_data(t,setting=None):
    setting=setting or ProviderSetting.objects.get(pk=1)
    credits=t.credits_override if t.credits_override is not None else (setting.refined_credits if t.tier=="refined" else setting.standard_credits)
    return {"id":uid(t.pk),"name":t.name,"category":t.category,"tier":t.tier,"style_key":t.style_key,"style_name":t.style_name,"prompt":t.prompt,"version":t.version,"credits":credits,"credits_override":t.credits_override,"status":t.status}
def attempt_data(a):
    return {"id":uid(a.pk),"sequence":a.sequence,"status":a.status,"estimated_cost_cents":str(a.estimated_cost_cents),"actual_cost_cents":str(a.actual_cost_cents) if a.actual_cost_cents is not None else None,"cost_source":a.cost_source,"dispatched_at":iso(a.dispatched_at),"provider_request_id":a.provider_request_id,"usage":a.usage,"error_code":a.error_code,"elapsed_ms":a.elapsed_ms}
def job_data(j,admin=False):
    exists=bool(j.output) and j.status=="succeeded" and not j.deleted_at
    data={"id":uid(j.pk),"project_id":uid(j.project_id),"asset_id":uid(j.asset_id),"filename":j.asset.filename,"category":j.category,"tier":j.tier,"style_name":j.recipe_snapshot.get("style_name",j.style_key),"style_key":j.style_key,"template_id":uid(j.template_id),"batch_id":uid(j.batch_id),"parent_job_id":uid(j.parent_job_id),"status":j.status,"review_status":j.review_status,"review_note":j.review_note,"credits":j.credits,"progress":j.progress,"original_url":f"/api/media/assets/{j.asset_id}/original","output_url":f"/api/media/jobs/{j.pk}/output" if exists else None,"thumbnail_url":f"/api/media/jobs/{j.pk}/thumbnail" if exists else f"/api/media/assets/{j.asset_id}/thumbnail","output_width":j.output_width,"output_height":j.output_height,"error_message":j.error_message,"error_code":j.error_code,"created_at":iso(j.created_at),"finished_at":iso(j.finished_at),"prompt":j.prompt,"custom_prompt":j.custom_prompt,"options":j.options,"recipe_snapshot":j.recipe_snapshot,"unknown_deadline":iso(j.unknown_deadline)}
    data["model"]=PUBLIC_MODEL_NAME
    data["model_statement"]=PUBLIC_MODEL_STATEMENT
    data["asset_original_url"]=f"/api/media/assets/{j.asset_id}/original"
    # Explain old final-expiry records without changing task history or exposing IDs.
    if j.status == "failed" and j.error_code == "unknown_expired":
        attempt = j.current_attempt if j.current_attempt_id else None
        status = attempt.http_status if attempt else None
        released = Reservation.objects.filter(job=j, status="released").exists()
        reason = (f"图像服务返回异常（HTTP {status}），本次未收到修图结果。"
                  if status and 500 <= status <= 599 and not attempt.response_received_at
                  else "结果核对期限内没有取得可交付的修图结果。")
        data["failure_reason"] = reason + ("预占积分已释放，可重新确认报价后处理。" if released else "请核对积分记录后重新确认报价。")
    if not admin: data["recipe_snapshot"]=public_recipe(j.recipe_snapshot)
    if j.recipe_snapshot.get("cloud_quality"):
        data["cloud_quality"]=j.recipe_snapshot["cloud_quality"]
        if data["cloud_quality"].get("fallback"):
            data["model_statement"]="云端局部编辑未通过检查 · 展示处理底图"
            data["recipe_snapshot"]={**data["recipe_snapshot"],"model_statement":data["model_statement"]}
    if j.recipe_snapshot.get("engine") == "local_skin_v1":
        engines = {"modnet_cutout":"MODNet", "modnet_background":"MODNet", "realesrgan":"Real-ESRGAN", "intel_sr4":"Intel Open Model Zoo 1032"}
        name = engines.get((j.options or {}).get("tool"), "星绘局部精修")
        label = "星绘局部精修 · " + (name if name != "星绘局部精修" else "传统图像处理")
        qc = j.recipe_snapshot.get("technical_quality", {})
        if qc.get("fallback"):
            label = "质检触发回退 · 展示处理底图"
        faces = qc.get("faces") or {}
        data["face_check"] = {key:faces[key] for key in ("decision","reason","original_faces","result_faces","cosines","landmark_offset_percent") if key in faces}
        data.update(model=name, model_statement=label)
        if not admin:
            data["recipe_snapshot"].update(engine="local_skin_v1", model=data["model"], model_statement=label)
    if j.parent_job_id: data["original_url"]=f"/api/media/jobs/{j.parent_job_id}/output"
    if admin:
        attempts=list(Attempt.objects.filter(job=j).order_by("sequence"))
        data.update({"tenant_id":uid(j.tenant_id),"tenant_name":j.tenant.name,"estimated_cost_cents":str(j.estimated_cost_cents),"recognized_revenue_cents":j.recognized_revenue_cents,"attempts":[attempt_data(a) for a in attempts]})
    return data
def order_data(o):
    return {"id":uid(o.pk),"number":o.number,"tenant_id":uid(o.tenant_id),"tenant_name":o.tenant.name,"kind":o.kind,"amount_cents":o.amount_cents,"credits":o.credits,"recharge_rate":str(o.recharge_rate),"status":o.status,"plan_code":o.plan_code,"payment_method":o.payment_method,"payment_reference":o.payment_reference,"customer_note":o.customer_note,"admin_note":o.admin_note,"created_at":iso(o.created_at),"paid_at":iso(o.paid_at),"refunded_cents":o.refunded_cents,"product_snapshot":o.product_snapshot}
def refund_data(r):
    return {"id":uid(r.pk),"order_id":uid(r.order_id),"order_number":r.order.number,"tenant_name":r.order.tenant.name,"amount_cents":r.amount_cents,"credits":r.credits,"status":r.status,"reference":r.reference,"payment_reference":r.payment_reference,"confirmed_at":iso(r.confirmed_at),"cancelled_at":iso(r.cancelled_at),"reason":r.reason,"created_at":iso(r.created_at)}
def saved_recipe_data(r):
    return {"id":uid(r.pk),"name":r.name,"template_id":uid(r.template_id),"category":r.category,"tier":r.tier,"style_key":r.style_key,"custom_prompt":r.custom_prompt,"options":r.options}
def settings_data(s,admin=False):
    data={"standard_credits":s.standard_credits,"refined_credits":s.refined_credits,"model":PUBLIC_MODEL_NAME,"public_model":PUBLIC_MODEL_NAME,"model_statement":PUBLIC_MODEL_STATEMENT,"brand_name":BRAND_NAME,"payment_mode":"manual","payment_instructions":s.manual_payment_instructions,"retention_days":s.retention_days}
    if admin:
        from django.conf import settings
        data.update({"model":s.model,"default_recharge_rate":str(s.default_recharge_rate),"default_api_cost_cents":str(s.default_api_cost_cents),"manual_payment_instructions":s.manual_payment_instructions,"image_size":s.image_size,"image_quality":s.image_quality,"key_configured":bool(settings.IMAGE_API_KEY),"api_base_url":settings.IMAGE_API_BASE_URL,"cost_version":s.cost_version})
    return data
