"""Transactional credit accounting. A verified candidate is billed once; review is separate.

All writers acquire Tenant -> Wallet -> dependent rows. The initial UPDATE is
also a real SQLite write lock; select_for_update alone would not protect SQLite.
Never call a payment provider or image provider while holding these transactions.
"""

import hashlib
import json
import time
import uuid
from datetime import timedelta, timezone as datetime_timezone
from decimal import Decimal, ROUND_FLOOR
from functools import wraps

from django.db import IntegrityError, OperationalError, connection, transaction
from django.db.models import Case, DecimalField, F, IntegerField, Q, Sum, Value, When
from django.db.models.functions import Coalesce
from django.utils import timezone

from .models import (
    Allocation, Attempt, AuditEvent, CreditLedger, CreditLot, Job,
    MembershipPeriod, Order, Plan, Refund, Reservation, Tenant, Wallet,
)


MAX_CREDITS = 10**12
MAX_TOPUP_CENTS = 10_000_000
RESULT_RECOVERY_GRACE = timedelta(minutes=15)


def received_result_deadline(job, attempt):
    """A receipt persisted before the original cutoff gets one fixed recovery window.

    This does not move the job deadline or renew a reservation. The caller must
    still restore and validate the existing image, and fence the current lease.
    """
    deadline = job.unknown_deadline
    if (not deadline or job.status not in ("processing", "unknown")
            or not attempt or attempt.status not in ("dispatched", "unknown")
            or attempt.pk != job.current_attempt_id
            or attempt.job_id != job.pk or not job.lease_token
            or attempt.lease_token != job.lease_token or not attempt.dispatched_at
            or not attempt.response_received_at or not attempt.checkpoint_path
            or not attempt.dispatched_at <= attempt.response_received_at <= deadline):
        return deadline
    return deadline + RESULT_RECOVERY_GRACE


class BillingError(Exception):
    def __init__(self, code, message):
        self.code = code
        self.message = message
        super().__init__(message)


def _atomic_retry(function):
    """Retry a whole short transaction, never a piece of an outer transaction."""
    @wraps(function)
    def wrapped(*args, **kwargs):
        outer_transaction = connection.in_atomic_block
        for number in range(6):
            try:
                with transaction.atomic():
                    return function(*args, **kwargs)
            except OperationalError as exc:
                text = str(exc).lower()
                retryable = any(word in text for word in ("locked", "busy", "deadlock", "serialize", "serialization"))
                if not retryable or outer_transaction:
                    raise
                if number == 5:
                    raise BillingError("ACCOUNT_BUSY", "账户正在处理另一笔操作，请稍后重试。") from None
                time.sleep(0.025 * (2**number))
            except IntegrityError:
                raise BillingError("BILLING_CONFLICT", "操作与已有记录冲突，请刷新核对；未重复入账或扣款。") from None
    return wrapped


def _pk(value):
    return getattr(value, "pk", value)


def _integer(value, label, *, minimum=0, maximum=MAX_CREDITS):
    if isinstance(value, bool) or not isinstance(value, int) or not minimum <= value <= maximum:
        raise BillingError("INVALID_AMOUNT", f"{label}必须是{minimum}到{maximum}之间的整数。")
    return value


def _staff(actor):
    if not actor or not actor.is_active or not actor.is_staff:
        raise BillingError("FORBIDDEN", "此操作需要平台管理员核验。")


def _reference(value, label="付款凭证编号"):
    if not isinstance(value, str) or not value.strip() or len(value.strip()) > 160:
        raise BillingError("INVALID_REFERENCE", f"请填写有效的{label}，最多160字符。")
    return value.strip()


def _event_key(value):
    if not isinstance(value, str) or not value.strip() or len(value) > 255:
        raise BillingError("IDEMPOTENCY_REQUIRED", "此积分操作需要有效的唯一业务编号。")
    return value


def _fingerprint(payload):
    return hashlib.sha256(json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")).hexdigest()


def _lock_wallet(tenant_id):
    # Preserve this ordering in the worker and all admin mutation paths.
    if Tenant.objects.filter(pk=tenant_id).update(recharge_rate=F("recharge_rate")) != 1:
        raise BillingError("TENANT_NOT_FOUND", "影楼账户不存在。")
    wallet, _ = Wallet.objects.get_or_create(tenant_id=tenant_id)
    Wallet.objects.filter(pk=wallet.pk).update(available=F("available"))
    return wallet


def _wallet_delta(wallet, available=0, reserved=0, consumed=0):
    query = Wallet.objects.filter(pk=wallet.pk)
    changes = {}
    for field, delta in (("available", available), ("reserved", reserved), ("consumed", consumed)):
        if delta < 0:
            query = query.filter(**{f"{field}__gte": -delta})
        if delta:
            changes[field] = F(field) + delta
    if changes and query.update(**changes, updated_at=timezone.now()) != 1:
        raise BillingError("BALANCE_CONFLICT", "积分余额已变化，本次操作未扣款，请刷新后重试。")


def _audit(tenant_id, actor, action, obj, metadata=None):
    AuditEvent.objects.create(
        tenant_id=tenant_id, actor=actor, action=action,
        object_type=obj.__class__.__name__, object_id=str(obj.pk), metadata=metadata or {},
    )


def _expire_locked(wallet, now):
    lots = list(CreditLot.objects.filter(tenant_id=wallet.tenant_id, expires_at__lte=now, available__gt=0).order_by("id"))
    total = sum(lot.available for lot in lots)
    _wallet_delta(wallet, available=-total)
    for lot in lots:
        credits = lot.available
        CreditLot.objects.filter(pk=lot.pk, available=credits).update(available=0, expired=F("expired") + credits)
        CreditLedger.objects.create(
            tenant_id=wallet.tenant_id, lot=lot, order=lot.order, kind="expire",
            delta_available=-credits, event_key=f"expire:{lot.pk}:{lot.expired + credits}",
            note="未预占的积分到期失效；已预占任务仍按原价格结算。",
        )
    return {"lots": len(lots), "expired_credits": total}


def _grant_locked(wallet, credits, kind, paid_cents, order, expires_at, event_key, actor, note):
    _integer(credits, "积分", minimum=1)
    _integer(paid_cents, "实付金额（分）")
    _event_key(event_key)
    if kind not in CreditLot.Kind.values:
        raise BillingError("INVALID_CREDIT_KIND", "积分来源无效。")
    if kind in (CreditLot.Kind.TRIAL, CreditLot.Kind.COMPENSATION) and paid_cents:
        raise BillingError("FREE_CREDITS_HAVE_NO_REVENUE", "试用和补偿积分的实付金额必须为零。")
    if expires_at is not None and timezone.is_naive(expires_at):
        raise BillingError("INVALID_EXPIRY", "积分到期时间必须包含时区。")
    expiry = expires_at.astimezone(datetime_timezone.utc).isoformat() if expires_at else None
    payload = {
        "tenant": str(wallet.tenant_id), "credits": credits, "kind": kind,
        "paid_cents": paid_cents, "order": str(_pk(order)) if order else None,
        "expires_at": expiry, "note": str(note),
    }
    digest = _fingerprint(payload)
    previous = CreditLedger.objects.filter(event_key=event_key).select_related("lot").first()
    if previous:
        if previous.tenant_id != wallet.tenant_id or previous.payload_hash != digest or not previous.lot_id:
            raise BillingError("IDEMPOTENCY_CONFLICT", "此业务编号已用于不同的积分操作。")
        return previous.lot
    if order:
        order = Order.objects.get(pk=_pk(order))
        if order.tenant_id != wallet.tenant_id:
            raise BillingError("TENANT_MISMATCH", "积分来源不属于当前影楼。")
        if order.status != Order.Status.PAID or order.kind != kind or order.amount_cents != paid_cents or order.credits != credits:
            raise BillingError("ORDER_FUNDING_MISMATCH", "积分发放与已核验订单的金额或权益不一致。")
        if CreditLot.objects.filter(order=order).exists():
            raise BillingError("ORDER_ALREADY_FUNDED", "此订单已发放积分。")
    elif paid_cents or kind in (CreditLot.Kind.TOPUP, CreditLot.Kind.MEMBERSHIP):
        raise BillingError("PAID_ORDER_REQUIRED", "充值及会员积分必须关联已核验收款的订单。")
    lot = CreditLot.objects.create(
        tenant_id=wallet.tenant_id, order=order, kind=kind, original_credits=credits,
        available=credits, paid_cents=paid_cents, expires_at=expires_at,
    )
    _wallet_delta(wallet, available=credits)
    CreditLedger.objects.create(
        tenant_id=wallet.tenant_id, lot=lot, order=order, kind="grant", delta_available=credits,
        event_key=event_key, payload_hash=digest, actor=actor, note=str(note)[:2000],
    )
    return lot


def _activate_periods_locked(wallet, now):
    tenant_id = wallet.tenant_id
    changed = 0
    granted = 0
    periods = list(MembershipPeriod.objects.filter(tenant_id=tenant_id).exclude(status="refunded").order_by("starts_at", "id"))
    if not periods:
        return {"activated": 0, "granted_credits": 0}
    blocked_orders = set(Refund.objects.filter(order__tenant_id=tenant_id, status="pending").values_list("order_id", flat=True))
    for period in periods:
        if period.status == "scheduled" and period.starts_at <= now and period.order_id not in blocked_orders:
            if period.credits_granted_at is None:
                _grant_locked(
                    wallet, period.credits, "membership", period.order.amount_cents,
                    period.order, period.ends_at, f"membership:{period.pk}", None,
                    f"会员周期积分：{period.plan_code}",
                )
                period.credits_granted_at = now
                granted += period.credits
            period.status = "active" if period.ends_at > now else "expired"
            period.save(update_fields=["status", "credits_granted_at"])
            changed += 1
        elif period.status == "active" and period.ends_at <= now:
            period.status = "expired"
            period.save(update_fields=["status"])
            changed += 1
    current = next((p for p in periods if p.status == "active" and p.starts_at <= now < p.ends_at), None)
    # Do not erase a platform override on every read; update limits at a period transition.
    if changed:
        if current:
            Tenant.objects.filter(pk=tenant_id).update(
                plan_code=current.plan_code, plan_expires_at=current.ends_at,
                seat_limit=current.seats, concurrency_limit=current.concurrency, storage_limit_mb=current.storage_mb,
            )
        else:
            Tenant.objects.filter(pk=tenant_id).update(
                plan_code="trial", plan_expires_at=None, seat_limit=1,
                concurrency_limit=1, storage_limit_mb=1024,
            )
    return {"activated": changed, "granted_credits": granted}


@_atomic_retry
def ensure_wallet(tenant):
    wallet = _lock_wallet(_pk(tenant))
    now = timezone.now()
    _activate_periods_locked(wallet, now)
    _expire_locked(wallet, now)
    wallet.refresh_from_db()
    return wallet


@_atomic_retry
def grant_credits(tenant, credits, kind, paid_cents=0, order=None, expires_at=None, event_key=None, actor=None, note=""):
    wallet = _lock_wallet(_pk(tenant))
    lot = _grant_locked(wallet, credits, kind, paid_cents, order, expires_at, event_key, actor, note)
    _expire_locked(wallet, timezone.now())
    lot.refresh_from_db()
    return lot


def _job_for_wallet(job, wallet):
    current = Job.objects.select_related("asset", "project", "batch", "parent_job").get(pk=_pk(job))
    if current.tenant_id != wallet.tenant_id or current.asset.tenant_id != wallet.tenant_id or current.project.tenant_id != wallet.tenant_id:
        raise BillingError("TENANT_MISMATCH", "任务、照片和项目必须属于同一影楼。")
    if current.asset.project_id != current.project_id or (current.batch_id and (current.batch.tenant_id != wallet.tenant_id or current.batch.project_id != current.project_id)):
        raise BillingError("PROJECT_MISMATCH", "任务的照片与批次项目不一致。")
    if current.parent_job_id and current.parent_job.tenant_id != wallet.tenant_id:
        raise BillingError("TENANT_MISMATCH", "返工来源不属于当前影楼。")
    return current


@_atomic_retry
def reserve_job(job, actor=None):
    wallet = _lock_wallet(job.tenant_id)
    current = _job_for_wallet(job, wallet)
    existing = Reservation.objects.filter(job=current).first()
    if existing:
        if existing.tenant_id != current.tenant_id or existing.credits != current.credits:
            raise BillingError("IDEMPOTENCY_CONFLICT", "此任务的积分报价与原预占记录不一致。")
        if existing.status == "released":
            raise BillingError("RESERVATION_CLOSED", "此任务的积分已释放，请创建新任务。")
        if existing.status == "settled":
            return existing
        if current.status in ("failed", "cancelled") or current.deleted_at:
            raise BillingError("JOB_CLOSED", "任务已关闭，不能继续预占积分。")
        return existing
    if not Tenant.objects.get(pk=wallet.tenant_id).is_active:
        raise BillingError("TENANT_INACTIVE", "影楼账户当前已停用。")
    if current.status not in ("queued", "processing") or current.deleted_at or current.asset.deleted_at or current.cancelled_at:
        raise BillingError("JOB_CLOSED", "任务不可预占积分。")
    credits = _integer(current.credits, "任务积分", minimum=1)
    if current.batch_id:
        committed = Reservation.objects.filter(job__batch_id=current.batch_id, status__in=["held", "settled"]).aggregate(total=Sum("credits"))["total"] or 0
        if committed + credits > current.batch.max_credits:
            raise BillingError("BATCH_BUDGET_EXCEEDED", "本批次预占及已结算积分超过已确认预算，任务未扣款。")
    now = timezone.now()
    _activate_periods_locked(wallet, now)
    _expire_locked(wallet, now)
    if Wallet.objects.filter(pk=wallet.pk, available__gte=credits).update(
        available=F("available") - credits, reserved=F("reserved") + credits, updated_at=now,
    ) != 1:
        raise BillingError("INSUFFICIENT_CREDITS", "可用积分不足，请充值或减少本批照片数量。")
    reservation = Reservation.objects.create(
        tenant_id=current.tenant_id, job=current, credits=credits, idempotency_key=f"reserve:{current.pk}",
    )
    lots = CreditLot.objects.filter(tenant_id=current.tenant_id, available__gt=0).filter(
        Q(expires_at__isnull=True) | Q(expires_at__gt=now)
    ).annotate(free_first=Case(When(paid_cents=0, then=Value(0)), default=Value(1), output_field=IntegerField())).order_by(
        F("expires_at").asc(nulls_last=True), "free_first", "created_at", "id"
    )
    remaining = credits
    for lot in lots:
        take = min(lot.available, remaining)
        if CreditLot.objects.filter(pk=lot.pk, available__gte=take).update(available=F("available") - take, reserved=F("reserved") + take) != 1:
            raise BillingError("BALANCE_CONFLICT", "积分批次已变化，请刷新重试。")
        Allocation.objects.create(reservation=reservation, lot=lot, credits=take)
        CreditLedger.objects.create(
            tenant_id=current.tenant_id, lot=lot, reservation=reservation, order=lot.order,
            kind="reserve", delta_available=-take, delta_reserved=take,
            event_key=f"reserve:{current.pk}:{lot.pk}", actor=actor, note="任务积分预占，尚未结算。",
        )
        remaining -= take
        if not remaining:
            break
    if remaining:
        raise BillingError("BALANCE_INCONSISTENT", "积分批次与账户不一致，本次操作已撤销，请联系管理员核对。")
    return reservation


@_atomic_retry
def settle_job(job, actor=None, *, attempt_id=None, lease_token=None):
    """Caller must fence its current attempt and validate/store the candidate first."""
    wallet = _lock_wallet(job.tenant_id)
    current = _job_for_wallet(job, wallet)
    reservation = Reservation.objects.filter(job=current).first()
    if not reservation:
        raise BillingError("NOT_RESERVED", "任务尚未预占积分，不能结算。")
    if reservation.tenant_id != current.tenant_id or reservation.credits != current.credits:
        raise BillingError("IDEMPOTENCY_CONFLICT", "任务结算金额与原报价不一致。")
    if reservation.status == "settled":
        job.recognized_revenue_cents = current.recognized_revenue_cents
        return reservation
    if reservation.status != "held":
        raise BillingError("RESERVATION_CLOSED", "任务已释放积分，迟到结果不能再次扣款。")
    now = timezone.now()
    if current.deleted_at or current.asset.deleted_at or current.status in ("failed", "cancelled"):
        raise BillingError("JOB_CLOSED", "任务已关闭，不能再结算。")
    if current.unknown_deadline and current.unknown_deadline <= now:
        # Accept only the current persisted attempt/lease. A caller-provided
        # timestamp, another job's receipt or an old lease cannot extend billing.
        receipt = None
        if (attempt_id and lease_token and attempt_id == current.current_attempt_id
                and lease_token == current.lease_token):
            receipt = Attempt.objects.filter(pk=attempt_id, job=current, lease_token=lease_token).first()
        recovery_deadline = received_result_deadline(current, receipt)
        if not recovery_deadline or recovery_deadline <= now:
            raise BillingError("UNKNOWN_DEADLINE_PASSED", "结果核验期限已过，请释放预占积分。")
    allocations = list(reservation.allocations.select_related("lot").order_by("lot_id"))
    if sum(a.credits for a in allocations) != reservation.credits:
        raise BillingError("BALANCE_INCONSISTENT", "预占明细不完整，结算已撤销。")
    _wallet_delta(wallet, reserved=-reservation.credits, consumed=reservation.credits)
    recognized = 0
    for allocation in allocations:
        lot = allocation.lot
        if lot.tenant_id != current.tenant_id or lot.reserved < allocation.credits:
            raise BillingError("BALANCE_INCONSISTENT", "预占批次不一致，结算已撤销。")
        cumulative = lot.paid_cents * (lot.consumed + allocation.credits) // lot.original_credits
        revenue = cumulative - lot.recognized_revenue_cents
        if revenue < 0:
            raise BillingError("REVENUE_INCONSISTENT", "历史收入分摊不一致，结算已撤销。")
        CreditLot.objects.filter(pk=lot.pk, reserved__gte=allocation.credits).update(
            reserved=F("reserved") - allocation.credits, consumed=F("consumed") + allocation.credits,
            recognized_revenue_cents=cumulative,
        )
        allocation.revenue_cents = revenue
        allocation.save(update_fields=["revenue_cents"])
        CreditLedger.objects.create(
            tenant_id=current.tenant_id, lot=lot, reservation=reservation, order=lot.order,
            kind="settle", delta_reserved=-allocation.credits, delta_consumed=allocation.credits,
            revenue_cents=revenue, event_key=f"settle:{current.pk}:{lot.pk}", actor=actor,
            note="已生成并保存通过基础检查的候选图；人工审片单独记录。",
        )
        recognized += revenue
    reservation.status = "settled"
    reservation.settled_at = now
    reservation.save(update_fields=["status", "settled_at"])
    Job.objects.filter(pk=current.pk).update(recognized_revenue_cents=recognized)
    job.recognized_revenue_cents = recognized
    return reservation


@_atomic_retry
def release_job(job, reason="", actor=None):
    wallet = _lock_wallet(job.tenant_id)
    current = _job_for_wallet(job, wallet)
    reservation = Reservation.objects.filter(job=current).first()
    if not reservation or reservation.status in ("released", "settled"):
        return reservation
    if reservation.tenant_id != current.tenant_id:
        raise BillingError("TENANT_MISMATCH", "预占记录不属于当前影楼。")
    now = timezone.now()
    allocations = list(reservation.allocations.select_related("lot").order_by("lot_id"))
    if sum(a.credits for a in allocations) != reservation.credits:
        raise BillingError("BALANCE_INCONSISTENT", "预占明细不完整，释放已撤销。")
    restored = 0
    for allocation in allocations:
        lot = allocation.lot
        if lot.tenant_id != current.tenant_id or lot.reserved < allocation.credits:
            raise BillingError("BALANCE_INCONSISTENT", "预占批次不一致，释放已撤销。")
        expired = bool(lot.expires_at and lot.expires_at <= now)
        destination = "expired" if expired else "available"
        CreditLot.objects.filter(pk=lot.pk).update(
            reserved=F("reserved") - allocation.credits,
            **{destination: F(destination) + allocation.credits},
        )
        available = 0 if expired else allocation.credits
        restored += available
        CreditLedger.objects.create(
            tenant_id=current.tenant_id, lot=lot, reservation=reservation, order=lot.order,
            kind="release_expired" if expired else "release", delta_available=available,
            delta_reserved=-allocation.credits, event_key=f"release:{current.pk}:{lot.pk}", actor=actor,
            note=(str(reason) + ("；原批次已过期，未转换为永久积分。" if expired else ""))[:2000],
        )
    _wallet_delta(wallet, available=restored, reserved=-reservation.credits)
    reservation.status = "released"
    reservation.released_at = now
    reservation.save(update_fields=["status", "released_at"])
    return reservation


@_atomic_retry
def _expire_one(tenant_id):
    wallet = _lock_wallet(tenant_id)
    now = timezone.now()
    _activate_periods_locked(wallet, now)
    return _expire_locked(wallet, now)


def expire_credits(tenant=None):
    with transaction.atomic():
        ids = [_pk(tenant)] if tenant is not None else list(Tenant.objects.order_by("id").values_list("id", flat=True))
    result = {"tenants": 0, "lots": 0, "expired_credits": 0}
    for tenant_id in ids:
        changed = _expire_one(tenant_id)
        result["tenants"] += 1
        result["lots"] += changed["lots"]
        result["expired_credits"] += changed["expired_credits"]
    return result


@_atomic_retry
def _activate_one(tenant_id):
    wallet = _lock_wallet(tenant_id)
    now = timezone.now()
    result = _activate_periods_locked(wallet, now)
    _expire_locked(wallet, now)
    return result


def activate_due_memberships():
    with transaction.atomic():
        ids = list(MembershipPeriod.objects.filter(status__in=["scheduled", "active"]).values_list("tenant_id", flat=True).distinct())
    result = {"tenants": 0, "activated": 0, "granted_credits": 0}
    for tenant_id in ids:
        changed = _activate_one(tenant_id)
        result["tenants"] += 1
        result["activated"] += changed["activated"]
        result["granted_credits"] += changed["granted_credits"]
    return result


@_atomic_retry
def create_order(tenant, user, kind, amount_cents=None, plan_code=None, idempotency_key=""):
    wallet = _lock_wallet(_pk(tenant))
    current_tenant = Tenant.objects.get(pk=wallet.tenant_id)
    if not current_tenant.is_active:
        raise BillingError("TENANT_INACTIVE", "影楼账户当前已停用。")
    if kind not in Order.Kind.values:
        raise BillingError("INVALID_ORDER_KIND", "订单类型无效。")
    if not isinstance(idempotency_key, str) or len(idempotency_key) > 160:
        raise BillingError("INVALID_IDEMPOTENCY_KEY", "订单业务编号无效。")
    key = idempotency_key.strip() or f"order:{uuid.uuid4().hex}"
    requested = {"tenant": str(current_tenant.pk), "user": str(_pk(user)), "kind": kind, "amount_cents": amount_cents, "plan_code": plan_code or ""}
    previous = Order.objects.filter(idempotency_key=key).first()
    if previous:
        if previous.product_snapshot.get("request") != requested:
            raise BillingError("IDEMPOTENCY_CONFLICT", "此业务编号已用于不同的订单。")
        return previous
    rate = current_tenant.recharge_rate
    if not rate.is_finite() or rate <= 0:
        raise BillingError("INVALID_RECHARGE_RATE", "影楼充值比例尚未正确配置，请联系管理员。")
    if kind == "topup":
        amount = _integer(amount_cents, "充值金额（分）", minimum=100, maximum=MAX_TOPUP_CENTS)
        if plan_code:
            raise BillingError("INVALID_PRODUCT", "充值订单不能附带会员套餐。")
        credits = int((Decimal(amount) * rate / Decimal(100)).to_integral_value(rounding=ROUND_FLOOR))
        _integer(credits, "充值积分", minimum=1)
        snapshot = {"kind": kind, "amount_cents": amount, "credits": credits, "recharge_rate": str(rate), "request": requested}
        code = ""
    else:
        if not isinstance(plan_code, str) or not plan_code:
            raise BillingError("PLAN_REQUIRED", "请选择有效的会员套餐。")
        plan = Plan.objects.filter(code=plan_code, is_active=True).first()
        if not plan:
            raise BillingError("PLAN_UNAVAILABLE", "此会员套餐当前不可购买。")
        amount = _integer(plan.price_cents, "会员价格（分）", minimum=1, maximum=MAX_TOPUP_CENTS)
        credits = _integer(plan.credits, "会员积分", minimum=1)
        if amount_cents is not None and (isinstance(amount_cents, bool) or amount_cents != amount):
            raise BillingError("AMOUNT_MISMATCH", "会员价格以已发布套餐为准。")
        code = plan.code
        snapshot = {
            "kind": kind, "code": code, "name": plan.name, "amount_cents": amount,
            "credits": credits, "seats": plan.seats, "concurrency": plan.concurrency,
            "storage_mb": plan.storage_mb, "features": plan.features, "period_days": 30,
            "recharge_rate": str(rate), "request": requested,
        }
    number = f"P{timezone.now():%Y%m%d%H%M%S}{uuid.uuid4().hex[:12].upper()}"
    order = Order.objects.create(
        tenant=current_tenant, user=user, number=number, kind=kind, amount_cents=amount,
        credits=credits, recharge_rate=rate, plan_code=code, product_snapshot=snapshot,
        idempotency_key=key,
    )
    _audit(current_tenant.pk, user, "order.created", order, {"amount_cents": amount, "credits": credits, "kind": kind})
    return order


@_atomic_retry
def confirm_order(order, actor, payment_reference, paid_amount_cents):
    _staff(actor)
    reference = _reference(payment_reference)
    _integer(paid_amount_cents, "实收金额（分）", minimum=1)
    wallet = _lock_wallet(order.tenant_id)
    current = Order.objects.get(pk=_pk(order), tenant_id=wallet.tenant_id)
    if paid_amount_cents != current.amount_cents:
        raise BillingError("AMOUNT_MISMATCH", "实收金额与订单金额不一致，未入账。")
    if current.status in ("paid", "refunded"):
        if current.payment_reference != reference:
            raise BillingError("PAYMENT_REFERENCE_CONFLICT", "此订单已使用另一付款凭证核验。")
        return current
    if current.status != "pending":
        raise BillingError("ORDER_CLOSED", "订单已取消，不能直接核验入账；请先核对实际收款。")
    if Order.objects.filter(payment_reference=reference).exclude(pk=current.pk).exists():
        raise BillingError("PAYMENT_REFERENCE_USED", "该付款凭证已用于其他订单，不能重复入账。")
    if current.kind == "membership" and Refund.objects.filter(order__tenant_id=current.tenant_id, order__kind="membership", status="pending").exists():
        raise BillingError("MEMBERSHIP_REFUND_PENDING", "影楼有待核验的会员退款，请先完成或撤销退款，再核验新的续费订单。")
    now = timezone.now()
    current.status = "paid"
    current.payment_reference = reference
    current.paid_at = now
    current.save(update_fields=["status", "payment_reference", "paid_at"])
    if current.kind == "topup":
        _grant_locked(wallet, current.credits, "topup", current.amount_cents, current, None,
                      f"order:{current.pk}:paid", actor, "管理员已核验实际收款，充值积分到账。")
    else:
        snapshot = current.product_snapshot
        last = MembershipPeriod.objects.filter(tenant_id=current.tenant_id, status__in=["scheduled", "active"]).order_by("-ends_at").first()
        starts_at = max(now, last.ends_at) if last else now
        MembershipPeriod.objects.create(
            tenant_id=current.tenant_id, order=current, plan_code=current.plan_code,
            starts_at=starts_at, ends_at=starts_at + timedelta(days=snapshot["period_days"]),
            credits=current.credits, seats=snapshot["seats"], concurrency=snapshot["concurrency"], storage_mb=snapshot["storage_mb"],
        )
        _activate_periods_locked(wallet, now)
        _expire_locked(wallet, now)
    _audit(current.tenant_id, actor, "order.payment_confirmed", current, {"amount_cents": current.amount_cents, "payment_reference": reference})
    return current


@_atomic_retry
def cancel_order(order, actor=None):
    wallet = _lock_wallet(order.tenant_id)
    current = Order.objects.get(pk=_pk(order), tenant_id=wallet.tenant_id)
    if current.status == "cancelled":
        return current
    if current.status != "pending":
        raise BillingError("ORDER_ALREADY_PAID", "已核验收款的订单需要走退款流程。")
    current.status = "cancelled"
    current.save(update_fields=["status"])
    _audit(current.tenant_id, actor, "order.cancelled", current)
    return current


@_atomic_retry
def request_refund(order, actor, reason):
    wallet = _lock_wallet(order.tenant_id)
    current = Order.objects.get(pk=_pk(order), tenant_id=wallet.tenant_id)
    existing = Refund.objects.filter(order=current, status__in=["pending", "confirmed"]).order_by("-created_at").first()
    if existing:
        return existing
    if current.status != "paid" or current.refunded_cents:
        raise BillingError("ORDER_NOT_REFUNDABLE", "仅支持已核验收款且尚未退款的整单退款。")
    now = timezone.now()
    _activate_periods_locked(wallet, now)
    _expire_locked(wallet, now)
    if current.kind == "membership":
        period = MembershipPeriod.objects.filter(order=current).first()
        if not period or period.status != "scheduled" or period.credits_granted_at is not None or period.starts_at <= now:
            raise BillingError("MEMBERSHIP_ALREADY_STARTED", "此会员周期已经启用，首版自助退款仅支持尚未开始的续费周期；请联系平台人工核对。")
        if MembershipPeriod.objects.filter(tenant_id=current.tenant_id, status__in=["scheduled", "active"], starts_at__gte=period.ends_at).exists():
            raise BillingError("REFUND_LATER_PERIODS_FIRST", "请从最后一个尚未开始的会员周期依次申请退款，避免已付款的后续周期产生空档。")
    lots = list(CreditLot.objects.filter(order=current).order_by("id"))
    if current.kind == "topup" and not lots:
        raise BillingError("ORDER_CREDITS_MISSING", "未找到订单对应的积分批次，请联系管理员核对。")
    for lot in lots:
        if lot.tenant_id != current.tenant_id or lot.consumed or lot.reserved or lot.refund_reserved or lot.refunded or lot.expired or lot.available != lot.original_credits:
            raise BillingError("CREDITS_ALREADY_USED", "此订单积分已消费、预占或失效，首版仅支持完全未使用且无预占的整单退款。")
    total = sum(lot.available for lot in lots)
    if lots and total != current.credits:
        raise BillingError("BALANCE_INCONSISTENT", "订单积分批次不完整，未发起退款。")
    pending_amount = current.refunds.filter(status="pending").aggregate(total=Sum("amount_cents"))["total"] or 0
    if current.refunded_cents + pending_amount + current.amount_cents > current.amount_cents:
        raise BillingError("REFUND_LIMIT_EXCEEDED", "累计退款和待核验退款不能超过实付金额。")
    refund = Refund.objects.create(
        order=current, amount_cents=current.amount_cents, credits=current.credits,
        reference=f"R{uuid.uuid4().hex.upper()}", reason=str(reason or "")[:2000], actor=actor,
    )
    _wallet_delta(wallet, available=-total, reserved=total)
    for lot in lots:
        CreditLot.objects.filter(pk=lot.pk).update(available=0, refund_reserved=F("refund_reserved") + lot.available)
        CreditLedger.objects.create(
            tenant_id=current.tenant_id, lot=lot, order=current, kind="refund_hold",
            delta_available=-lot.available, delta_reserved=lot.available,
            event_key=f"refund:{refund.pk}:hold:{lot.pk}", actor=actor,
            note="退款申请待管理员核验实际退款，对应积分已冻结。",
        )
    if not lots:
        CreditLedger.objects.create(tenant_id=current.tenant_id, order=current, kind="refund_hold", event_key=f"refund:{refund.pk}:hold", actor=actor, note="未开始的会员周期暂停生效，等待实际退款核验。")
    _audit(current.tenant_id, actor, "refund.requested", refund, {"order_id": str(current.pk), "amount_cents": current.amount_cents})
    return refund


@_atomic_retry
def confirm_refund(refund, actor, reference):
    _staff(actor)
    payment_reference = _reference(reference, "实际退款凭证编号")
    order = Order.objects.get(pk=refund.order_id)
    wallet = _lock_wallet(order.tenant_id)
    current = Refund.objects.select_related("order").get(pk=_pk(refund))
    order = current.order
    if current.status == "confirmed":
        if current.payment_reference != payment_reference:
            raise BillingError("REFUND_REFERENCE_CONFLICT", "此退款已使用另一凭证核验。")
        return current
    if current.status != "pending":
        raise BillingError("REFUND_CLOSED", "退款申请已经撤销，请先核对实际款项。")
    if Refund.objects.filter(payment_reference=payment_reference).exclude(pk=current.pk).exists():
        raise BillingError("REFUND_REFERENCE_USED", "此退款凭证已核验其他退款，不能重复使用。")
    if order.status != "paid" or order.refunded_cents + current.amount_cents > order.amount_cents:
        raise BillingError("REFUND_LIMIT_EXCEEDED", "退款状态或累计金额不符，未重复记账。")
    lots = list(CreditLot.objects.filter(order=order).order_by("id"))
    held = sum(lot.refund_reserved for lot in lots)
    if lots and (held != current.credits or any(lot.consumed or lot.reserved or lot.refund_reserved != lot.original_credits for lot in lots)):
        raise BillingError("REFUND_BALANCE_CONFLICT", "退款冻结积分不完整，未确认退款。")
    if order.kind == "topup" and not lots:
        raise BillingError("REFUND_BALANCE_CONFLICT", "退款冻结积分不存在，未确认退款。")
    _wallet_delta(wallet, reserved=-held)
    for lot in lots:
        CreditLot.objects.filter(pk=lot.pk).update(refund_reserved=0, refunded=F("refunded") + lot.refund_reserved)
        CreditLedger.objects.create(
            tenant_id=order.tenant_id, lot=lot, order=order, kind="refund", delta_reserved=-lot.refund_reserved,
            event_key=f"refund:{current.pk}:confirmed:{lot.pk}", actor=actor, note="管理员已核验实际退款，冻结积分已撤销。",
        )
    if not lots:
        CreditLedger.objects.create(tenant_id=order.tenant_id, order=order, kind="refund", event_key=f"refund:{current.pk}:confirmed", actor=actor, note="未开始的会员周期已核验退款。")
    now = timezone.now()
    updated = Order.objects.filter(pk=order.pk, status="paid", refunded_cents__lte=F("amount_cents") - current.amount_cents).update(
        refunded_cents=F("refunded_cents") + current.amount_cents, status="refunded", refunded_at=now,
    )
    if updated != 1:
        raise BillingError("REFUND_LIMIT_EXCEEDED", "累计退款超出实付金额，操作已撤销。")
    if order.kind == "membership":
        period = MembershipPeriod.objects.filter(order=order, status="scheduled", credits_granted_at__isnull=True).first()
        if not period:
            raise BillingError("MEMBERSHIP_ALREADY_STARTED", "会员周期已经启用，不能确认此退款。")
        period.status = "refunded"
        period.save(update_fields=["status"])
    current.status = "confirmed"
    current.payment_reference = payment_reference
    current.confirmed_at = now
    current.save(update_fields=["status", "payment_reference", "confirmed_at"])
    _audit(order.tenant_id, actor, "refund.confirmed", current, {"amount_cents": current.amount_cents, "payment_reference": payment_reference})
    return current


@_atomic_retry
def cancel_refund(refund, actor):
    _staff(actor)
    order = Order.objects.get(pk=refund.order_id)
    wallet = _lock_wallet(order.tenant_id)
    current = Refund.objects.select_related("order").get(pk=_pk(refund))
    order = current.order
    if current.status == "cancelled":
        return current
    if current.status != "pending":
        raise BillingError("REFUND_ALREADY_CONFIRMED", "已核验实际退款的记录不能撤销。")
    now = timezone.now()
    lots = list(CreditLot.objects.filter(order=order, refund_reserved__gt=0).order_by("id"))
    restored = 0
    held = 0
    for lot in lots:
        credits = lot.refund_reserved
        expired = bool(lot.expires_at and lot.expires_at <= now)
        destination = "expired" if expired else "available"
        CreditLot.objects.filter(pk=lot.pk).update(refund_reserved=0, **{destination: F(destination) + credits})
        available = 0 if expired else credits
        restored += available
        held += credits
        CreditLedger.objects.create(
            tenant_id=order.tenant_id, lot=lot, order=order, kind="refund_release_expired" if expired else "refund_release",
            delta_available=available, delta_reserved=-credits,
            event_key=f"refund:{current.pk}:cancelled:{lot.pk}", actor=actor,
            note="退款申请已撤销，积分退回原来源批次；过期批次保持失效。",
        )
    _wallet_delta(wallet, available=restored, reserved=-held)
    current.status = "cancelled"
    current.cancelled_at = now
    current.save(update_fields=["status", "cancelled_at"])
    if order.kind == "membership":
        period = MembershipPeriod.objects.get(order=order)
        if period.status == "scheduled" and period.starts_at <= now:
            duration = period.ends_at - period.starts_at
            previous = MembershipPeriod.objects.filter(tenant_id=order.tenant_id, status__in=["active", "scheduled"]).exclude(pk=period.pk).order_by("-ends_at").first()
            period.starts_at = max(now, previous.ends_at) if previous else now
            period.ends_at = period.starts_at + duration
            period.save(update_fields=["starts_at", "ends_at"])
        if not lots:
            CreditLedger.objects.create(tenant_id=order.tenant_id, order=order, kind="refund_release", event_key=f"refund:{current.pk}:cancelled", actor=actor, note="会员退款申请已撤销，周期恢复排期。")
        _activate_periods_locked(wallet, now)
    _audit(order.tenant_id, actor, "refund.cancelled", current)
    return current


def _time_filter(query, field, start, end):
    if start is not None:
        query = query.filter(**{f"{field}__gte": start})
    if end is not None:
        query = query.filter(**{f"{field}__lt": end})
    return query


@_atomic_retry
def finance_summary(tenant=None, start=None, end=None):
    """Operational consumption revenue, not an accounting revenue-recognition policy.

    Date boundaries are [start, end). Cash is dated by actual confirmation;
    consumption is dated by settlement; provider cost is dated by dispatch.
    Failed/unknown calls still incur estimated cost until a confirmed cost exists.
    """
    orders = Order.objects.filter(paid_at__isnull=False)
    refunds = Refund.objects.filter(status="confirmed")
    entries = CreditLedger.objects.all()
    attempts = Attempt.objects.filter(Q(dispatched_at__isnull=False) | Q(actual_cost_cents__isnull=False))
    if tenant is not None:
        tenant_id = _pk(tenant)
        orders = orders.filter(tenant_id=tenant_id)
        refunds = refunds.filter(order__tenant_id=tenant_id)
        entries = entries.filter(tenant_id=tenant_id)
        attempts = attempts.filter(job__tenant_id=tenant_id)
    orders = _time_filter(orders, "paid_at", start, end)
    refunds = _time_filter(refunds, "confirmed_at", start, end)
    entries = _time_filter(entries, "created_at", start, end)
    attempts = attempts.annotate(cost_at=Coalesce("dispatched_at", "created_at"))
    attempts = _time_filter(attempts, "cost_at", start, end).annotate(
        effective_cost=Coalesce("actual_cost_cents", "estimated_cost_cents", output_field=DecimalField(max_digits=24, decimal_places=4))
    )
    cash_received = orders.aggregate(total=Sum("amount_cents"))["total"] or 0
    cash_refunded = refunds.aggregate(total=Sum("amount_cents"))["total"] or 0
    revenue = entries.aggregate(total=Sum("revenue_cents"))["total"] or 0
    if connection.vendor == "sqlite":
        # SQLite aggregates NUMERIC with binary floats. Read each fixed-precision
        # DecimalField and sum Decimals so preview finance does not accumulate drift.
        cost = Decimal("0")
        unconfirmed_cost = Decimal("0")
        call_count = 0
        unconfirmed_count = 0
        for actual, estimated, source in attempts.values_list("actual_cost_cents", "estimated_cost_cents", "cost_source").iterator(chunk_size=1000):
            effective = actual if actual is not None else estimated
            cost += effective
            call_count += 1
            if actual is None or source in ("estimated", "unknown"):
                unconfirmed_cost += effective
                unconfirmed_count += 1
    else:
        cost = attempts.aggregate(total=Sum("effective_cost"))["total"] or Decimal("0")
        unconfirmed = attempts.filter(Q(actual_cost_cents__isnull=True) | Q(cost_source__in=["estimated", "unknown"]))
        unconfirmed_cost = unconfirmed.aggregate(total=Sum("effective_cost"))["total"] or Decimal("0")
        call_count = attempts.count()
        unconfirmed_count = unconfirmed.count()
    cost = cost.quantize(Decimal("0.0001"))
    unconfirmed_cost = unconfirmed_cost.quantize(Decimal("0.0001"))
    return {
        "cash_received_cents": cash_received,
        "cash_refunded_cents": cash_refunded,
        "cash_net_cents": cash_received - cash_refunded,
        "recognized_revenue_cents": revenue,
        "api_cost_cents": cost,
        "estimated_profit_cents": Decimal(revenue) - cost,
        "unconfirmed_cost_cents": unconfirmed_cost,
        "confirmed_cost_cents": cost - unconfirmed_cost,
        "api_call_count": call_count,
        "unconfirmed_call_count": unconfirmed_count,
    }
