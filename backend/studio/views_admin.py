import uuid
from datetime import timedelta,datetime,time
from decimal import Decimal
from django.conf import settings
from django.db import transaction
from django.db.models import F,Sum,Q
from django.utils import timezone
from .models import *
from .helpers import *
from .serializers import *
from .billing import finance_summary,ensure_wallet,grant_credits,confirm_order,confirm_refund,cancel_refund
from .catalog import active_category_keys
from .views_assets import storage_used

@api(["GET"],staff=True)
def overview(request):
    summary=finance_summary()
    tenants=[]
    for t in Tenant.objects.order_by("-created_at")[:200]:
        row=tenant_data(t,admin=True);row["wallet"]=wallet_data(ensure_wallet(t));row["summary"]=finance_summary(t);row["storage_used_bytes"]=storage_used(t)
        tenants.append(row)
    series=[]
    today=timezone.localdate()
    for n in range(13,-1,-1):
        date=today-timedelta(days=n)
        start=timezone.make_aware(datetime.combine(date,time.min))
        s=finance_summary(start=start,end=start+timedelta(days=1))
        series.append({"date":date.isoformat(),"revenue_cents":s["recognized_revenue_cents"],"cost_cents":s["api_cost_cents"],"profit_cents":s["estimated_profit_cents"]})
    audits=AuditEvent.objects.select_related("actor","tenant").order_by("-created_at")[:40]
    now=timezone.now()
    operations={
        "tenant_count":Tenant.objects.count(),
        "active_tenant_count":Tenant.objects.filter(is_active=True).count(),
        "paying_tenant_count":Order.objects.filter(paid_at__isnull=False).values("tenant_id").distinct().count(),
        "active_memberships":MembershipPeriod.objects.filter(starts_at__lte=now,ends_at__gt=now).exclude(status="refunded").values("tenant_id").distinct().count(),
        "pending_orders":Order.objects.filter(status="pending").count(),
        "pending_refunds":Refund.objects.filter(status="pending").count(),
        "running_jobs":Job.objects.filter(deleted_at=None,status__in=["queued","processing"]).count(),
        "unknown_jobs":Job.objects.filter(deleted_at=None,status="unknown").count(),
        "failed_jobs":Job.objects.filter(deleted_at=None,status="failed",created_at__gte=now-timedelta(days=7)).count(),
        "unconfirmed_calls":summary["unconfirmed_call_count"],
        "active_plans":Plan.objects.filter(is_active=True).count(),
        "published_templates":RecipeTemplate.objects.filter(status="published",category__in=active_category_keys()).count(),
    }
    return {"summary":summary,"operations":operations,"tenants":tenants,"recent_jobs":[job_data(j,True) for j in Job.objects.select_related("asset","tenant").filter(deleted_at=None).order_by("-created_at")[:20]],
       "pending_orders":[order_data(o) for o in Order.objects.select_related("tenant").filter(status="pending").order_by("-created_at")[:50]],"cost_series":series,
       "recent_audit":[{"id":uid(a.pk),"action":a.action,"actor":a.actor.first_name if a.actor else "系统","tenant_name":a.tenant.name if a.tenant else "平台","created_at":iso(a.created_at),"metadata":a.metadata} for a in audits]}
@api(["GET","PATCH"],staff=True)
def admin_settings(request):
    if request.method=="GET": return {"settings":settings_data(ProviderSetting.objects.get(pk=1),True)}
    data=body(request)
    allowed={"default_recharge_rate","default_api_cost_cents","standard_credits","refined_credits","retention_days","manual_payment_instructions","image_size","image_quality"}
    if set(data)-allowed: raise ApiError("invalid_setting","包含不允许修改的配置")
    with transaction.atomic():
        s=ProviderSetting.objects.select_for_update().get(pk=1)
        before=settings_data(s,True)
        if "default_recharge_rate" in data: s.default_recharge_rate=decimal_value(data["default_recharge_rate"],"默认充值比例","0.0001","10000")
        if "default_api_cost_cents" in data: s.default_api_cost_cents=decimal_value(data["default_api_cost_cents"],"API每次调用成本","0","10000000")
        for field,label,low,high in [("standard_credits","普修积分",1,100000),("refined_credits","精修积分",1,100000),("retention_days","保存天数",1,365)]:
            if field in data: setattr(s,field,integer(data[field],label,low,high))
        if "manual_payment_instructions" in data: s.manual_payment_instructions=text(data["manual_payment_instructions"],"收款说明",2000)
        if "image_size" in data:
            if data["image_size"] not in ("1024x1024","1024x1536","1536x1024"): raise ApiError("invalid_size","输出规格无效")
            s.image_size=data["image_size"]
        if "image_quality" in data:
            if data["image_quality"] not in ("low","medium","high"): raise ApiError("invalid_quality","模型质量档位无效")
            s.image_quality=data["image_quality"]
        s.model=settings.IMAGE_MODEL
        s.cost_version+=1;s.save()
        after=settings_data(s,True);audit(request,"platform.settings",s,metadata={"before":before,"after":after})
    return {"settings":settings_data(s,True)}
@api(["GET","PATCH"],staff=True)
def tenant_detail(request,pk):
    if request.method=="GET":
        t=Tenant.objects.get(pk=pk);row=tenant_data(t,admin=True);row["wallet"]=wallet_data(ensure_wallet(t));row["summary"]=finance_summary(t);return {"tenant":row}
    data=body(request)
    allowed={"name","recharge_rate","api_cost_override_cents","concurrency_limit","seat_limit","storage_limit_mb","is_active"}
    if set(data)-allowed: raise ApiError("invalid_setting","包含不允许修改的影楼配置")
    with transaction.atomic():
        t=Tenant.objects.select_for_update().get(pk=pk)
        before=tenant_data(t,admin=True)
        if "name" in data: t.name=text(data["name"],"影楼名称",100,True)
        if "recharge_rate" in data: t.recharge_rate=decimal_value(data["recharge_rate"],"充值比例","0.0001","10000")
        if "api_cost_override_cents" in data: t.api_cost_override_cents=None if data["api_cost_override_cents"] is None else decimal_value(data["api_cost_override_cents"],"API调用成本","0","10000000")
        for field,label,maximum in [("concurrency_limit","并发上限",16),("seat_limit","成员席位",100),("storage_limit_mb","存储MB",10000000)]:
            if field in data: setattr(t,field,integer(data[field],label,1,maximum))
        if "is_active" in data: t.is_active=boolean(data["is_active"],"启用状态")
        t.save();audit(request,"tenant.settings",t,t,{"before":before,"after":tenant_data(t,admin=True)})
    return {"tenant":tenant_data(t,admin=True)}
@api(["POST"],staff=True)
def compensate(request,pk):
    data=body(request);tenant=Tenant.objects.get(pk=pk)
    credits=integer(data.get("credits"),"补偿积分",1,1000000)
    note=text(data.get("note"),"补偿原因",300,True)
    key=text(data.get("idempotency_key"),"补偿标识",120,True)
    if len(key)<8: raise ApiError("idempotency_key","补偿标识至少8字符")
    grant_credits(tenant,credits,"compensation",event_key="compensation:"+str(tenant.pk)+":"+key,actor=request.user,note=note)
    return {"wallet":wallet_data(ensure_wallet(tenant))}
@api(["GET"],staff=True)
def admin_orders(request):
    return {"orders":[order_data(o) for o in Order.objects.select_related("tenant").order_by("-created_at")[:500]],
            "refunds":[refund_data(r) for r in Refund.objects.select_related("order","order__tenant").order_by("-created_at")[:200]]}
@api(["POST"],staff=True)
def approve_order(request,pk):
    data=body(request);order=Order.objects.get(pk=pk)
    reference=text(data.get("payment_reference"),"实际收款凭证编号",150,True)
    amount=integer(data.get("paid_amount_cents"),"实际到账金额",1,10000000)
    order=confirm_order(order,request.user,reference,amount)
    return {"order":order_data(order)}
@api(["POST"],staff=True)
def approve_refund(request,pk):
    data=body(request);refund=Refund.objects.get(pk=pk)
    reference=text(data.get("reference"),"实际退款凭证",150,True)
    refund=confirm_refund(refund,request.user,reference)
    return {"refund":refund_data(refund)}
@api(["POST"],staff=True)
def reject_refund(request,pk):
    refund=cancel_refund(Refund.objects.get(pk=pk),request.user)
    return {"refund":refund_data(refund)}
def template_admin_data(t,setting=None):
    out=template_data(t,setting)
    revisions=t.revisions.all()
    out["revisions"]=[{"version":r.version,"created_at":iso(r.created_at),"snapshot":r.snapshot} for r in sorted(revisions,key=lambda r:r.version,reverse=True)]
    return out
@api(["GET","POST"],staff=True)
def admin_templates(request):
    if request.method=="GET":
        rows=RecipeTemplate.objects.order_by("category","tier","style_key").prefetch_related("revisions")
        query=text(request.GET.get("q",""),"搜索内容",200)
        if query: rows=rows.filter(Q(name__icontains=query)|Q(style_name__icontains=query)|Q(style_key__icontains=query))
        category=text(request.GET.get("category",""),"分类",40)
        if category: rows=rows.filter(category=category)
        status=request.GET.get("status","")
        if status:
            if status not in ("draft","published","paused"): raise ApiError("template_status","发布状态无效")
            rows=rows.filter(status=status)
        tier=request.GET.get("tier","")
        if tier:
            if tier not in ("standard","refined"): raise ApiError("template_tier","修图档次无效")
            rows=rows.filter(tier=tier)
        setting=ProviderSetting.objects.get(pk=1)
        if "page" not in request.GET:
            return {"templates":[template_admin_data(t,setting) for t in rows]}
        page=integer(request.GET["page"],"页码",1,100000)
        page_size=integer(request.GET.get("page_size","12"),"每页数量",1,60)
        total=rows.count();pages=max(1,(total+page_size-1)//page_size);page=min(page,pages)
        return {"templates":[template_admin_data(t,setting) for t in rows[(page-1)*page_size:page*page_size]],
                "total":total,"page":page,"pages":pages,"page_size":page_size}
    data=body(request)
    category=text(data.get("category"),"分类",40,True);tier=text(data.get("tier"),"档次",20,True)
    if category not in active_category_keys() or tier not in ("standard","refined"): raise ApiError("template_category","分类或档次无效")
    key=text(data.get("style_key"),"风格标识",50,True)
    import re
    if not re.fullmatch("[a-z0-9_]+",key): raise ApiError("style_key","风格标识使用小写英文、数字、下划线")
    with transaction.atomic():
        t=RecipeTemplate.objects.create(category=category,tier=tier,style_key=key,style_name=text(data.get("style_name"),"风格名称",80,True),name=text(data.get("name"),"配方名称",120,True),prompt=text(data.get("prompt"),"提示词",12000,True),status="draft")
        TemplateRevision.objects.create(template=t,version=1,snapshot={"name":t.name,"prompt":t.prompt,"status":t.status,"credits_override":None},actor=request.user)
        audit(request,"template.create",t)
    return {"template":template_admin_data(t)}
@api(["PATCH"],staff=True)
def template_update(request,pk):
    data=body(request)
    if set(data)-{"name","prompt","status","credits_override"}: raise ApiError("template_field","包含不可修改的配方字段")
    with transaction.atomic():
        t=RecipeTemplate.objects.select_for_update().get(pk=pk)
        if "name" in data: t.name=text(data["name"],"配方名称",120,True)
        if "prompt" in data: t.prompt=text(data["prompt"],"提示词",12000,True)
        if "status" in data:
            if data["status"] not in ("draft","published","paused"): raise ApiError("template_status","发布状态无效")
            t.status=data["status"]
        if "credits_override" in data: t.credits_override=None if data["credits_override"] is None else integer(data["credits_override"],"配方积分",1,100000)
        t.version+=1;t.save()
        TemplateRevision.objects.create(template=t,version=t.version,snapshot={"name":t.name,"prompt":t.prompt,"status":t.status,"credits_override":t.credits_override},actor=request.user)
        audit(request,"template.publish",t,metadata={"version":t.version,"status":t.status})
    return {"template":template_admin_data(t)}
@api(["POST"],staff=True)
def template_rollback(request,pk):
    version=integer(body(request).get("version"),"版本",1,1000000)
    with transaction.atomic():
        t=RecipeTemplate.objects.select_for_update().get(pk=pk)
        r=TemplateRevision.objects.get(template=t,version=version)
        for key in ("name","prompt","status","credits_override"): setattr(t,key,r.snapshot[key])
        t.version+=1;t.save()
        TemplateRevision.objects.create(template=t,version=t.version,snapshot=r.snapshot,actor=request.user)
        audit(request,"template.rollback",t,metadata={"source_version":version,"new_version":t.version})
    return {"template":template_admin_data(t)}
@api(["GET"],staff=True)
def admin_jobs(request):
    rows=Job.objects.select_related("asset","tenant").filter(deleted_at=None).order_by("-created_at")[:500]
    return {"jobs":[job_data(j,True) for j in rows]}
@api(["PATCH"],staff=True)
def attempt_cost(request,pk):
    data=body(request)
    amount=decimal_value(data.get("actual_cost_cents"),"核验API成本","0","10000000")
    note=text(data.get("note"),"核验说明",500,True)
    with transaction.atomic():
        a=Attempt.objects.select_for_update().select_related("job","job__tenant").get(pk=pk)
        if a.dispatched_at is None: raise ApiError("not_dispatched","未发出的尝试不能记供应商费用")
        before={"actual_cost_cents":str(a.actual_cost_cents) if a.actual_cost_cents is not None else None,"cost_source":a.cost_source}
        a.actual_cost_cents=amount;a.cost_source="manual";a.save(update_fields=["actual_cost_cents","cost_source"])
        audit(request,"attempt.cost_verified",a,a.job.tenant,{"before":before,"after":{"actual_cost_cents":str(amount),"cost_source":"manual"},"note":note})
    return {"attempt":attempt_data(a)}

