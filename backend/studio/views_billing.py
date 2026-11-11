from django.db import transaction
from django.utils import timezone
from .models import *
from .helpers import *
from .serializers import *
from .billing import ensure_wallet,create_order,cancel_order,request_refund

@api(["GET"],roles=FINANCE_ROLES)
def wallet(request):
    tenant=request.tenant
    w=ensure_wallet(tenant)
    ledger=CreditLedger.objects.filter(tenant=tenant).order_by("-created_at")[:200]
    lots=CreditLot.objects.filter(tenant=tenant).order_by("-created_at")[:100]
    orders=Order.objects.filter(tenant=tenant).select_related("tenant")
    order_status=request.GET.get("order_status","all")
    if order_status!="all":
        if order_status not in ("pending","paid","cancelled","refunded"):
            raise ApiError("order_status","订单状态无效")
        orders=orders.filter(status=order_status)
    orders=orders.order_by("-created_at")[:100]
    return {"wallet":wallet_data(w),"recharge_rate":str(tenant.recharge_rate),
      "ledger":[{"id":uid(l.pk),"kind":l.kind,"delta_available":l.delta_available,"delta_reserved":l.delta_reserved,"delta_consumed":l.delta_consumed,"note":l.note,"created_at":iso(l.created_at)} for l in ledger],
      "lots":[{"id":uid(l.pk),"kind":l.kind,"original_credits":l.original_credits,"available":l.available,"reserved":l.reserved,"consumed":l.consumed,"refund_reserved":l.refund_reserved,"refunded":l.refunded,"expired":l.expired,"expires_at":iso(l.expires_at)} for l in lots],
      "orders":[order_data(o) for o in orders],
      "refunds":[refund_data(r) for r in Refund.objects.filter(order__tenant=tenant).select_related("order","order__tenant").order_by("-created_at")[:100]]}
@api(["GET","POST"],roles=FINANCE_ROLES)
def orders(request):
    tenant=request.tenant
    if request.method=="GET": return {"orders":[order_data(o) for o in Order.objects.filter(tenant=tenant).select_related("tenant").order_by("-created_at")[:200]]}
    data=body(request);kind=data.get("kind")
    if kind not in ("topup","membership"): raise ApiError("order_kind","商品类型无效")
    amount=integer(data.get("amount_cents"),"充值金额",100,10000000) if kind=="topup" else None
    key=text(data.get("idempotency_key"),"订单标识",120,True)
    if len(key)<8: raise ApiError("invalid_key","订单标识无效")
    order=create_order(tenant,request.user,kind,amount_cents=amount,plan_code=data.get("plan_code"),idempotency_key=key)
    return {"order":order_data(order)}
@api(["POST"],roles=FINANCE_ROLES)
def order_note(request,pk):
    note=text(body(request).get("note"),"转账说明",1000,True)
    with transaction.atomic():
        order=Order.objects.select_for_update().get(pk=pk,tenant=request.tenant,status="pending")
        order.customer_note=note;order.save(update_fields=["customer_note"])
        audit(request,"order.payment_note",order,request.tenant)
    return {"order":order_data(order)}
@api(["POST"],roles=FINANCE_ROLES)
def order_cancel(request,pk):
    order=Order.objects.get(pk=pk,tenant=request.tenant)
    order=cancel_order(order,actor=request.user)
    return {"order":order_data(order)}
@api(["POST"],roles=FINANCE_ROLES)
def order_refund(request,pk):
    order=Order.objects.get(pk=pk,tenant=request.tenant)
    reason=text(body(request).get("reason"),"退款原因",500,True)
    refund=request_refund(order,request.user,reason)
    return {"refund":refund_data(refund)}
