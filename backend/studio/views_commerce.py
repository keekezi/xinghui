"""Platform commerce operations. All records are staff-only and audited."""
import csv
import io
import re
import uuid
from datetime import date, datetime, time, timedelta
from decimal import Decimal

from django.db import transaction
from django.db.models import Q
from django.http import HttpResponse
from django.utils import timezone

from .billing import finance_summary
from .helpers import ApiError, api, audit, body, boolean, integer, text
from .models import Attempt, Order, Plan, Refund, Tenant
from .serializers import iso

PLAN_FIELDS = {"code", "name", "price_cents", "credits", "seats", "concurrency", "storage_mb", "features", "is_active"}


def plan_data(plan):
    return {
        "code": plan.code, "name": plan.name, "price_cents": plan.price_cents,
        "credits": plan.credits, "seats": plan.seats, "concurrency": plan.concurrency,
        "storage_mb": plan.storage_mb, "features": plan.features,
        "is_active": plan.is_active, "duration_days": 30,
    }


def _plan_values(data, create=False):
    allowed = PLAN_FIELDS if create else PLAN_FIELDS - {"code"}
    if set(data) - allowed:
        raise ApiError("plan_field", "包含不可修改的会员产品字段")
    if create and not {"code", "name", "price_cents", "credits", "seats", "concurrency", "storage_mb"}.issubset(data):
        raise ApiError("missing_field", "请填写会员标识、名称、售价、积分与全部服务额度")
    result = {}
    if "code" in data:
        code = text(data["code"], "会员标识", 64, True)
        if not re.fullmatch(r"[a-z][a-z0-9_-]{1,63}", code):
            raise ApiError("plan_code", "会员标识须以小写字母开头，使用 2—64 位小写字母、数字、下划线或连字符")
        if code == "trial":
            raise ApiError("plan_code", "trial 为基础空间保留标识")
        result["code"] = code
    if "name" in data:
        result["name"] = text(data["name"], "会员名称", 120, True)
    for key, label, low, high in (
        ("price_cents", "会员售价（分）", 1, 10000000),
        ("credits", "每周期积分", 1, 100000000),
        ("seats", "成员席位", 1, 100),
        ("concurrency", "并发任务数", 1, 16),
        ("storage_mb", "存储额度（MB）", 1, 10000000),
    ):
        if key in data:
            result[key] = integer(data[key], label, low, high)
    if "is_active" in data:
        result["is_active"] = boolean(data["is_active"], "上架状态")
    elif create:
        result["is_active"] = False
    if "features" in data:
        features = data["features"]
        if not isinstance(features, list) or len(features) > 12:
            raise ApiError("plan_features", "权益说明须为不超过 12 条的文本列表")
        normalized = [text(value, "权益说明", 120, True) for value in features]
        if len(set(normalized)) != len(normalized):
            raise ApiError("plan_features", "权益说明不能重复")
        result["features"] = normalized
    elif create:
        result["features"] = []
    return result


@api(["GET", "POST"], staff=True)
def plans(request):
    if request.method == "GET":
        return {"plans": [plan_data(p) for p in Plan.objects.order_by("-is_active", "price_cents", "code")]}
    values = _plan_values(body(request), create=True)
    with transaction.atomic():
        plan = Plan.objects.create(**values)
        audit(request, "plan.create", plan, metadata={"after": plan_data(plan)})
    return {"plan": plan_data(plan)}


@api(["PATCH"], staff=True)
def plan_detail(request, code):
    values = _plan_values(body(request))
    if not values:
        raise ApiError("missing_field", "请至少修改一项会员产品配置")
    with transaction.atomic():
        plan = Plan.objects.select_for_update().get(code=code)
        before = plan_data(plan)
        for key, value in values.items():
            setattr(plan, key, value)
        plan.save(update_fields=list(values))
        audit(request, "plan.update", plan, metadata={"before": before, "after": plan_data(plan)})
    # Existing orders/periods deliberately retain their frozen product snapshot.
    return {"plan": plan_data(plan)}


def _export_scope(request):
    allowed = {"kind", "tenant_id", "start", "end", "status"}
    if set(request.GET) - allowed:
        raise ApiError("export_filter", "包含不支持的导出筛选条件")
    for key in request.GET:
        if len(request.GET.getlist(key)) > 1:
            raise ApiError("export_filter", "筛选条件不能重复")
    kind = request.GET.get("kind", "summary")
    statuses = {
        "summary": set(),
        "orders": set(Order.Status.values),
        "refunds": {"pending", "confirmed", "cancelled"},
        "calls": {"dispatched", "succeeded", "failed", "unknown"},
    }
    if kind not in statuses:
        raise ApiError("export_kind", "导出内容无效")
    status = request.GET.get("status", "")
    if status and status not in statuses[kind]:
        raise ApiError("export_status", "当前报表不支持所选状态")
    tenant = None
    raw_id = request.GET.get("tenant_id", "")
    if raw_id:
        try:
            tenant_id = uuid.UUID(raw_id)
        except (ValueError, TypeError):
            raise ApiError("export_tenant", "影楼标识无效")
        tenant = Tenant.objects.get(pk=tenant_id)
    days = {}
    for key in ("start", "end"):
        raw = request.GET.get(key, "")
        if not raw:
            days[key] = None
            continue
        try:
            if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", raw):
                raise ValueError()
            days[key] = date.fromisoformat(raw)
            if not 2000 <= days[key].year <= 2100:
                raise ValueError()
        except (ValueError, TypeError):
            raise ApiError("export_date", "日期须为 2000—2100 年间的 YYYY-MM-DD")
    if days["start"] and days["end"] and days["start"] > days["end"]:
        raise ApiError("export_date", "开始日期不能晚于结束日期")
    start = timezone.make_aware(datetime.combine(days["start"], time.min)) if days["start"] else None
    end = timezone.make_aware(datetime.combine(days["end"] + timedelta(days=1), time.min)) if days["end"] else None
    return kind, tenant, start, end, status, days


def _filter_date(rows, field, start, end):
    if start:
        rows = rows.filter(**{field + "__gte": start})
    if end:
        rows = rows.filter(**{field + "__lt": end})
    return rows


def _safe_csv_cell(value):
    if value is None:
        return ""
    if not isinstance(value, str):
        return value
    # Keep user-authored names/references inert in Excel/LibreOffice.
    candidate = value.lstrip()
    if candidate.startswith(("=", "+", "-", "@")) or value.startswith(("\t", "\r", "\n")):
        return "'" + value
    return value


def _yuan(value):
    return Decimal(value or 0) / Decimal("100")


def _timestamp(value):
    return timezone.localtime(value).strftime("%Y-%m-%d %H:%M:%S") if value else ""


def _bounded(rows):
    if rows.count() > 50000:
        raise ApiError("export_too_large", "单次导出最多 50000 条，请缩小日期或影楼范围", 409)
    return rows


@api(["GET"], staff=True)
def finance_export(request):
    kind, tenant, start, end, status, days = _export_scope(request)
    buf = io.StringIO(newline="")
    buf.write("\ufeff")
    writer = csv.writer(buf)
    def write(row):
        writer.writerow([_safe_csv_cell(value) for value in row])
    if kind == "summary":
        write(["影楼编号", "影楼名称", "起始日（上海时间）", "截止日（包含）", "实际收款元", "实际退款元", "现金净额元",
               "消费分摊收入元", "模型成本元（含估算）", "已核实成本元", "待核实成本元", "估算毛利元", "计费调用次数", "待核实调用次数"])
        tenants = Tenant.objects.order_by("created_at")
        if tenant:
            tenants = tenants.filter(pk=tenant.pk)
        if tenants.count() > 5000:
            raise ApiError("export_too_large", "汇总影楼过多，请指定影楼后导出", 409)
        for item in tenants.iterator(chunk_size=100):
            s = finance_summary(item, start=start, end=end)
            write([str(item.pk), item.name, str(days["start"] or "全部时间"), str(days["end"] or "至今"),
                   _yuan(s["cash_received_cents"]), _yuan(s["cash_refunded_cents"]), _yuan(s["cash_net_cents"]),
                   _yuan(s["recognized_revenue_cents"]), _yuan(s["api_cost_cents"]), _yuan(s["confirmed_cost_cents"]),
                   _yuan(s["unconfirmed_cost_cents"]), _yuan(s["estimated_profit_cents"]), s["api_call_count"], s["unconfirmed_call_count"]])
    elif kind == "orders":
        write(["订单编号", "影楼编号", "影楼名称", "商品类型", "会员标识", "订单金额元", "冻结积分", "冻结充值比例",
               "状态", "实收时间（上海）", "已退金额元", "收款凭证", "创建时间（上海）", "客户说明"])
        rows = Order.objects.select_related("tenant").order_by("created_at", "id")
        if tenant:
            rows = rows.filter(tenant=tenant)
        if status:
            rows = rows.filter(status=status)
        rows = _bounded(_filter_date(rows, "created_at", start, end))
        for o in rows.iterator(chunk_size=500):
            write([o.number, str(o.tenant_id), o.tenant.name, o.get_kind_display(), o.plan_code, _yuan(o.amount_cents), o.credits,
                   o.recharge_rate, o.get_status_display(), _timestamp(o.paid_at), _yuan(o.refunded_cents), o.payment_reference,
                   _timestamp(o.created_at), o.customer_note])
    elif kind == "refunds":
        write(["退款编号", "原订单编号", "影楼名称", "申请退款元", "冻结积分", "状态", "申请时间（上海）",
               "实退时间（上海）", "实际退款凭证", "原因"])
        rows = Refund.objects.select_related("order", "order__tenant").order_by("created_at", "id")
        if tenant:
            rows = rows.filter(order__tenant=tenant)
        if status:
            rows = rows.filter(status=status)
        rows = _bounded(_filter_date(rows, "created_at", start, end))
        for r in rows.iterator(chunk_size=500):
            write([str(r.pk), r.order.number, r.order.tenant.name, _yuan(r.amount_cents), r.credits, r.get_status_display(),
                   _timestamp(r.created_at), _timestamp(r.confirmed_at), r.payment_reference, r.reason])
    else:
        write(["调用编号", "任务编号", "影楼名称", "照片文件名", "调用序号", "状态", "发送时间（上海）", "估算成本元",
               "已核实实际成本元", "本次计入成本元", "费用依据", "服务商请求编号"])
        rows = Attempt.objects.select_related("job", "job__tenant", "job__asset").filter(dispatched_at__isnull=False).order_by("dispatched_at", "id")
        if tenant:
            rows = rows.filter(job__tenant=tenant)
        if status:
            rows = rows.filter(status=status)
        rows = _bounded(_filter_date(rows, "dispatched_at", start, end))
        for a in rows.iterator(chunk_size=500):
            effective = a.actual_cost_cents if a.actual_cost_cents is not None else a.estimated_cost_cents
            confirmed = a.actual_cost_cents is not None and a.cost_source not in ("estimated", "unknown")
            write([str(a.pk), str(a.job_id), a.job.tenant.name, a.job.asset.filename, a.sequence, a.get_status_display(),
                   _timestamp(a.dispatched_at), _yuan(a.estimated_cost_cents),
                   _yuan(a.actual_cost_cents) if a.actual_cost_cents is not None else "", _yuan(effective),
                   "已核实：" + a.cost_source if confirmed else "待核实（含估算）", a.provider_request_id])
    audit(request, "finance.export", tenant=tenant, metadata={
        "kind": kind, "tenant_id": str(tenant.pk) if tenant else None,
        "start": str(days["start"]) if days["start"] else None, "end": str(days["end"]) if days["end"] else None, "status": status,
    })
    response = HttpResponse(buf.getvalue(), content_type="text/csv; charset=utf-8")
    response["Content-Disposition"] = 'attachment; filename="xinghui-' + kind + "-" + timezone.localdate().isoformat() + '.csv"'
    response["Cache-Control"] = "no-store, private"
    response["X-Content-Type-Options"] = "nosniff"
    return response

