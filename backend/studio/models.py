import uuid
from decimal import Decimal

from django.conf import settings
from django.core.exceptions import ValidationError
from django.core.validators import MinValueValidator
from django.db import models
from django.db.models import F, Q
from django.utils import timezone


def live_media(prefix=""):
    key=prefix+"media_expires_at"
    return Q(**{key+"__isnull":True}) | Q(**{key+"__gt":timezone.now()})


class UUIDModel(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)

    class Meta:
        abstract = True


class Tenant(UUIDModel):
    name = models.CharField(max_length=120)
    owner = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="owned_tenants")
    recharge_rate = models.DecimalField(max_digits=12, decimal_places=4, default=Decimal("4"), validators=[MinValueValidator(Decimal("0.0001"))])
    api_cost_override_cents = models.DecimalField(max_digits=14, decimal_places=4, null=True, blank=True, validators=[MinValueValidator(0)])
    plan_code = models.CharField(max_length=64, default="trial")
    plan_expires_at = models.DateTimeField(null=True, blank=True)
    concurrency_limit = models.PositiveIntegerField(default=1)
    seat_limit = models.PositiveIntegerField(default=1)
    storage_limit_mb = models.PositiveIntegerField(default=1024)
    new_photo_days = models.PositiveSmallIntegerField(default=7, db_default=7)
    is_active = models.BooleanField(default=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            models.CheckConstraint(condition=Q(recharge_rate__gt=0), name="tenant_positive_rate"),
            models.CheckConstraint(condition=Q(api_cost_override_cents__isnull=True) | Q(api_cost_override_cents__gte=0), name="tenant_nonnegative_cost"),
        ]

    def __str__(self):
        return self.name

    def storage_quota_mb(self):
        outgoing=self.storage_grants.aggregate(amount=models.Sum("megabytes"))["amount"] or 0
        grant=StudioBranchAllocation.objects.filter(target=self).select_related("source").first()
        incoming=grant.effective_mb() if grant else 0
        return max(0,self.storage_limit_mb-outgoing)+incoming


class UploadSession(UUIDModel):
    tenant = models.ForeignKey(Tenant, on_delete=models.CASCADE)
    user = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE)
    project = models.ForeignKey("Project", on_delete=models.CASCADE)
    request_key = models.UUIDField()
    filename = models.CharField(max_length=200)
    byte_size = models.PositiveBigIntegerField()
    reserved_bytes = models.PositiveBigIntegerField(default=0)
    sha256 = models.CharField(max_length=64)
    parts = models.JSONField(default=dict)
    asset = models.OneToOneField("Asset", null=True, on_delete=models.CASCADE)
    expires_at = models.DateTimeField(db_index=True)

    class Meta:
        constraints = [models.UniqueConstraint(fields=["tenant", "user", "request_key"], name="unique_upload_request")]


class TenantMember(UUIDModel):
    class Role(models.TextChoices):
        OWNER = "owner", "影楼所有者"
        ADMIN = "admin", "影楼管理员"
        OPERATOR = "operator", "修图操作员"
        REVIEWER = "reviewer", "审片员"
        BILLING = "billing", "财务"

    tenant = models.ForeignKey(Tenant, on_delete=models.CASCADE, related_name="members")
    user = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="tenant_memberships")
    role = models.CharField(max_length=20, choices=Role.choices, default=Role.OPERATOR)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [models.UniqueConstraint(fields=["tenant", "user"], name="unique_tenant_member")]


class Wallet(UUIDModel):
    tenant = models.OneToOneField(Tenant, on_delete=models.PROTECT, related_name="wallet")
    available = models.PositiveBigIntegerField(default=0)
    reserved = models.PositiveBigIntegerField(default=0)
    consumed = models.PositiveBigIntegerField(default=0)
    updated_at = models.DateTimeField(auto_now=True)


class Plan(UUIDModel):
    code = models.CharField(max_length=64, unique=True)
    name = models.CharField(max_length=120)
    price_cents = models.PositiveBigIntegerField()
    credits = models.PositiveBigIntegerField()
    seats = models.PositiveIntegerField(default=1)
    concurrency = models.PositiveIntegerField(default=1)
    storage_mb = models.PositiveIntegerField(default=1024)
    is_active = models.BooleanField(default=True)
    features = models.JSONField(default=list, blank=True)

    def __str__(self):
        return self.name


class PhotoCategory(models.Model):
    """Stable category keys keep existing projects, recipes and job snapshots addressable."""
    key = models.CharField(max_length=40, primary_key=True)
    name = models.CharField(max_length=80)
    description = models.CharField(max_length=300, blank=True, default="")
    group = models.CharField(max_length=40, default="custom")
    group_name = models.CharField(max_length=80, default="自定义品类")
    icon = models.CharField(max_length=40, default="camera")
    portrait_controls = models.BooleanField(default=True)
    rule = models.TextField(blank=True, default="")
    sort_order = models.PositiveIntegerField(default=1000)
    is_active = models.BooleanField(default=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["sort_order", "name", "key"]

    def __str__(self):
        return self.name


class Order(UUIDModel):
    class Kind(models.TextChoices):
        TOPUP = "topup", "充值"
        MEMBERSHIP = "membership", "会员"

    class Status(models.TextChoices):
        PENDING = "pending", "待收款核验"
        PAID = "paid", "已收款"
        CANCELLED = "cancelled", "已取消"
        REFUNDED = "refunded", "已退款"

    tenant = models.ForeignKey(Tenant, on_delete=models.PROTECT, related_name="orders")
    user = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="studio_orders")
    number = models.CharField(max_length=48, unique=True)
    kind = models.CharField(max_length=16, choices=Kind.choices)
    amount_cents = models.PositiveBigIntegerField()
    credits = models.PositiveBigIntegerField()
    recharge_rate = models.DecimalField(max_digits=12, decimal_places=4)
    plan_code = models.CharField(max_length=64, blank=True, default="")
    product_snapshot = models.JSONField(default=dict)
    status = models.CharField(max_length=16, choices=Status.choices, default=Status.PENDING)
    payment_method = models.CharField(max_length=32, default="manual")
    payment_reference = models.CharField(max_length=160, null=True, blank=True, unique=True)
    paid_at = models.DateTimeField(null=True, blank=True)
    idempotency_key = models.CharField(max_length=160, unique=True)
    customer_note = models.TextField(blank=True, default="")
    admin_note = models.TextField(blank=True, default="")
    refunded_cents = models.PositiveBigIntegerField(default=0)
    refunded_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        indexes = [models.Index(fields=["tenant", "created_at"], name="order_tenant_created")]
        constraints = [models.CheckConstraint(condition=Q(refunded_cents__lte=F("amount_cents")), name="order_refund_within_paid")]


class CreditLot(UUIDModel):
    class Kind(models.TextChoices):
        TRIAL = "trial", "试用"
        TOPUP = "topup", "充值"
        MEMBERSHIP = "membership", "会员周期"
        COMPENSATION = "compensation", "补偿"

    tenant = models.ForeignKey(Tenant, on_delete=models.PROTECT, related_name="credit_lots")
    order = models.ForeignKey(Order, null=True, blank=True, on_delete=models.PROTECT, related_name="credit_lots")
    kind = models.CharField(max_length=20, choices=Kind.choices)
    original_credits = models.PositiveBigIntegerField()
    available = models.PositiveBigIntegerField(default=0)
    reserved = models.PositiveBigIntegerField(default=0)
    consumed = models.PositiveBigIntegerField(default=0)
    refund_reserved = models.PositiveBigIntegerField(default=0)
    refunded = models.PositiveBigIntegerField(default=0)
    expired = models.PositiveBigIntegerField(default=0)
    paid_cents = models.PositiveBigIntegerField(default=0)
    recognized_revenue_cents = models.PositiveBigIntegerField(default=0)
    expires_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        indexes = [models.Index(fields=["tenant", "expires_at"], name="lot_tenant_expiry")]
        constraints = [
            models.UniqueConstraint(fields=["order"], condition=Q(order__isnull=False), name="one_credit_lot_per_order"),
            models.CheckConstraint(condition=Q(original_credits__gt=0), name="lot_positive_credits"),
            models.CheckConstraint(condition=Q(original_credits=F("available") + F("reserved") + F("consumed") + F("refund_reserved") + F("refunded") + F("expired")), name="lot_credit_conservation"),
            models.CheckConstraint(condition=Q(recognized_revenue_cents__lte=F("paid_cents")), name="lot_revenue_within_paid"),
        ]


class MembershipPeriod(UUIDModel):
    class Status(models.TextChoices):
        SCHEDULED = "scheduled", "待生效"
        ACTIVE = "active", "生效中"
        EXPIRED = "expired", "已到期"
        REFUNDED = "refunded", "已退款"

    tenant = models.ForeignKey(Tenant, on_delete=models.PROTECT, related_name="membership_periods")
    order = models.OneToOneField(Order, on_delete=models.PROTECT, related_name="membership_period")
    plan_code = models.CharField(max_length=64)
    starts_at = models.DateTimeField()
    ends_at = models.DateTimeField()
    credits = models.PositiveBigIntegerField()
    seats = models.PositiveIntegerField()
    concurrency = models.PositiveIntegerField()
    storage_mb = models.PositiveIntegerField()
    status = models.CharField(max_length=16, choices=Status.choices, default=Status.SCHEDULED)
    credits_granted_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        indexes = [models.Index(fields=["tenant", "starts_at", "ends_at"], name="membership_period_dates")]
        constraints = [models.CheckConstraint(condition=Q(ends_at__gt=F("starts_at")), name="membership_positive_period")]


class Project(UUIDModel):
    assignee = models.ForeignKey(TenantMember, null=True, blank=True, on_delete=models.SET_NULL, related_name="assigned_projects")
    order_reference = models.CharField(max_length=100, blank=True, db_default="", default="", db_index=True)
    tenant = models.ForeignKey(Tenant, on_delete=models.CASCADE, related_name="projects")
    name = models.CharField(max_length=160)
    category = models.CharField(max_length=40, default="maternity")
    description = models.TextField(blank=True, default="")
    client_name = models.CharField(max_length=120, blank=True, default="")
    shoot_date = models.DateField(null=True, blank=True)
    delivery_date = models.DateField(null=True, blank=True)
    status = models.CharField(max_length=16, default="active", choices=[("active", "制作中"), ("ready", "待交付"), ("delivered", "已交付")])
    created_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="studio_projects")
    archived = models.BooleanField(default=False)
    created_at = models.DateTimeField(auto_now_add=True)


def asset_upload_path(instance, filename):
    return f"tenants/{instance.tenant_id}/assets/{instance.pk}/{uuid.uuid4().hex}/{filename.rsplit('/', 1)[-1].rsplit(chr(92), 1)[-1]}"


class Asset(UUIDModel):
    # Null marks historical photos; deploying this migration does not shorten their existing policy.
    media_expires_at = models.DateTimeField(null=True, blank=True, db_index=True)
    tenant = models.ForeignKey(Tenant, on_delete=models.CASCADE, related_name="assets")
    project = models.ForeignKey(Project, on_delete=models.PROTECT, related_name="assets")
    uploaded_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="studio_assets")
    original = models.FileField(upload_to=asset_upload_path, max_length=500)
    working = models.FileField(upload_to=asset_upload_path, max_length=500, blank=True)
    thumbnail = models.FileField(upload_to=asset_upload_path, max_length=500, blank=True)
    filename = models.CharField(max_length=255)
    mime_type = models.CharField(max_length=100)
    byte_size = models.PositiveBigIntegerField(default=0)
    stored_bytes = models.PositiveBigIntegerField(default=0)
    width = models.PositiveIntegerField(default=0)
    height = models.PositiveIntegerField(default=0)
    sha256 = models.CharField(max_length=64)
    deleted_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        indexes = [models.Index(fields=["tenant", "sha256"], name="asset_tenant_digest")]


class RecipeTemplate(UUIDModel):
    category = models.CharField(max_length=40)
    tier = models.CharField(max_length=20)
    style_key = models.CharField(max_length=64)
    style_name = models.CharField(max_length=100)
    name = models.CharField(max_length=160)
    prompt = models.TextField()
    version = models.PositiveIntegerField(default=1)
    status = models.CharField(max_length=16, default="published", choices=[("published", "已发布"), ("draft", "草稿"), ("paused", "已暂停")])
    credits_override = models.PositiveBigIntegerField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [models.UniqueConstraint(fields=["category", "tier", "style_key"], name="unique_recipe_style")]


class TemplateRevision(UUIDModel):
    template = models.ForeignKey(RecipeTemplate, on_delete=models.PROTECT, related_name="revisions")
    version = models.PositiveIntegerField()
    snapshot = models.JSONField(default=dict)
    actor = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [models.UniqueConstraint(fields=["template", "version"], name="unique_template_revision")]


class StudioTone(UUIDModel):
    tenant = models.ForeignKey(Tenant, on_delete=models.CASCADE)
    lineage = models.UUIDField()
    name = models.CharField(max_length=100)
    parameters = models.JSONField()
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [models.UniqueConstraint(fields=["tenant", "lineage"], name="unique_studio_tone")]


class StudioDistribution(UUIDModel):
    source = models.ForeignKey(Tenant, on_delete=models.CASCADE, related_name="tone_distributions")
    target = models.ForeignKey(Tenant, on_delete=models.CASCADE, related_name="tone_subscriptions")
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["source", "target"], name="unique_studio_distribution"),
            models.CheckConstraint(condition=~Q(source=F("target")), name="distinct_distribution_tenants"),
        ]


class StudioToneRevision(UUIDModel):
    tone = models.ForeignKey(StudioTone, on_delete=models.CASCADE, related_name="revisions")
    sequence = models.PositiveIntegerField()
    parameters = models.JSONField()
    reason = models.CharField(max_length=20)
    source_version = models.PositiveIntegerField(null=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [models.UniqueConstraint(fields=["tone","sequence"],name="unique_tone_revision")]


class StudioBranchAllocation(models.Model):
    source=models.ForeignKey(Tenant,on_delete=models.PROTECT,related_name="storage_grants")
    target=models.OneToOneField(Tenant,on_delete=models.CASCADE,related_name="pilot_storage")
    megabytes=models.PositiveIntegerField()
    created_at=models.DateTimeField(auto_now_add=True)

    def effective_mb(self):
        if not self.source.is_active or self.source.owner_id!=self.target.owner_id:
            return 0
        # A later plan downgrade must not leave more total space than purchased.
        earlier=StudioBranchAllocation.objects.filter(source_id=self.source_id,pk__lt=self.pk).aggregate(amount=models.Sum("megabytes"))["amount"] or 0
        return min(self.megabytes,max(0,self.source.storage_limit_mb-earlier))


class SavedRecipe(UUIDModel):
    tenant = models.ForeignKey(Tenant, on_delete=models.CASCADE, related_name="saved_recipes")
    user = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="saved_recipes")
    name = models.CharField(max_length=160)
    template = models.ForeignKey(RecipeTemplate, on_delete=models.SET_NULL, null=True, blank=True)
    category = models.CharField(max_length=40)
    tier = models.CharField(max_length=20)
    style_key = models.CharField(max_length=64)
    custom_prompt = models.TextField(blank=True, default="")
    options = models.JSONField(default=dict, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)


class Batch(UUIDModel):
    tenant = models.ForeignKey(Tenant, on_delete=models.CASCADE, related_name="batches")
    project = models.ForeignKey(Project, on_delete=models.PROTECT, related_name="batches")
    created_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="studio_batches")
    max_credits = models.PositiveBigIntegerField()
    recipe_snapshot = models.JSONField(default=dict)
    sample_job = models.ForeignKey("Job", on_delete=models.SET_NULL, null=True, blank=True, related_name="sampled_batches")
    created_at = models.DateTimeField(auto_now_add=True)


class Job(UUIDModel):
    class Status(models.TextChoices):
        QUEUED = "queued", "排队中"
        PROCESSING = "processing", "处理中"
        SUCCEEDED = "succeeded", "已生成"
        FAILED = "failed", "失败"
        UNKNOWN = "unknown", "结果待核实"
        CANCELLED = "cancelled", "已取消"

    tenant = models.ForeignKey(Tenant, on_delete=models.CASCADE, related_name="jobs")
    project = models.ForeignKey(Project, on_delete=models.PROTECT, related_name="jobs")
    asset = models.ForeignKey(Asset, on_delete=models.PROTECT, related_name="jobs")
    created_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="studio_jobs")
    template = models.ForeignKey(RecipeTemplate, on_delete=models.SET_NULL, null=True, blank=True)
    batch = models.ForeignKey(Batch, on_delete=models.PROTECT, null=True, blank=True, related_name="jobs")
    parent_job = models.ForeignKey("self", on_delete=models.PROTECT, null=True, blank=True, related_name="child_jobs")
    category = models.CharField(max_length=40, default="maternity")
    tier = models.CharField(max_length=20, default="standard")
    style_key = models.CharField(max_length=64, default="natural")
    custom_prompt = models.TextField(blank=True, default="")
    prompt = models.TextField(blank=True, default="")
    recipe_snapshot = models.JSONField(default=dict)
    options = models.JSONField(default=dict, blank=True)
    status = models.CharField(max_length=16, choices=Status.choices, default=Status.QUEUED)
    review_status = models.CharField(max_length=16, default="pending", choices=[("pending", "待审片"), ("approved", "已通过"), ("rework", "待返工"), ("rejected", "未采用")])
    credits = models.PositiveBigIntegerField()
    recognized_revenue_cents = models.PositiveBigIntegerField(default=0)
    estimated_cost_cents = models.DecimalField(max_digits=14, decimal_places=4, default=Decimal("0"))
    output = models.FileField(upload_to="outputs/%Y/%m/%d", max_length=500, blank=True)
    output_thumbnail = models.FileField(upload_to="output-thumbnails/%Y/%m/%d", max_length=500, blank=True)
    output_width = models.PositiveIntegerField(default=0)
    output_height = models.PositiveIntegerField(default=0)
    output_bytes = models.PositiveBigIntegerField(default=0)
    progress = models.PositiveSmallIntegerField(default=0)
    error_code = models.CharField(max_length=100, blank=True, default="")
    error_message = models.TextField(blank=True, default="")
    lease_token = models.CharField(max_length=128, blank=True, default="")
    lease_expires_at = models.DateTimeField(null=True, blank=True)
    current_attempt = models.ForeignKey("Attempt", on_delete=models.SET_NULL, null=True, blank=True, related_name="current_for_jobs")
    idempotency_key = models.CharField(max_length=160, unique=True)
    started_at = models.DateTimeField(null=True, blank=True)
    finished_at = models.DateTimeField(null=True, blank=True)
    unknown_deadline = models.DateTimeField(null=True, blank=True)
    cancelled_at = models.DateTimeField(null=True, blank=True)
    deleted_at = models.DateTimeField(null=True, blank=True)
    review_note = models.TextField(blank=True, default="")
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        indexes = [
            models.Index(fields=["status", "created_at"], name="job_dispatch_queue"),
            models.Index(fields=["tenant", "status"], name="job_tenant_status"),
        ]


class Attempt(UUIDModel):
    job = models.ForeignKey(Job, on_delete=models.PROTECT, related_name="attempts")
    sequence = models.PositiveIntegerField()
    status = models.CharField(max_length=16, default="prepared", choices=[("prepared", "待发送"), ("dispatched", "已发送"), ("succeeded", "成功"), ("failed", "失败"), ("unknown", "未知")])
    lease_token = models.CharField(max_length=128, blank=True, default="")
    client_request_id = models.CharField(max_length=160, blank=True, default="")
    provider_request_id = models.CharField(max_length=255, blank=True, default="")
    dispatched_at = models.DateTimeField(null=True, blank=True)
    response_received_at = models.DateTimeField(null=True, blank=True)
    finished_at = models.DateTimeField(null=True, blank=True)
    checkpoint_path = models.CharField(max_length=500, blank=True, default="")
    usage = models.JSONField(default=dict, blank=True)
    estimated_cost_cents = models.DecimalField(max_digits=14, decimal_places=4, default=Decimal("0"))
    actual_cost_cents = models.DecimalField(max_digits=14, decimal_places=4, null=True, blank=True)
    cost_source = models.CharField(max_length=16, default="estimated", choices=[("estimated", "估算"), ("manual", "人工核验"), ("provider", "服务商实测"), ("unknown", "待核实")])
    cost_version = models.PositiveIntegerField(default=1)
    http_status = models.PositiveSmallIntegerField(null=True, blank=True)
    error_code = models.CharField(max_length=100, blank=True, default="")
    safe_error_message = models.TextField(blank=True, default="")
    elapsed_ms = models.PositiveBigIntegerField(default=0)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["job", "sequence"], name="unique_job_attempt"),
            models.CheckConstraint(condition=Q(estimated_cost_cents__gte=0), name="attempt_nonnegative_estimate"),
            models.CheckConstraint(condition=Q(actual_cost_cents__isnull=True) | Q(actual_cost_cents__gte=0), name="attempt_nonnegative_actual"),
        ]


class Reservation(UUIDModel):
    tenant = models.ForeignKey(Tenant, on_delete=models.PROTECT, related_name="reservations")
    job = models.OneToOneField(Job, on_delete=models.PROTECT, related_name="reservation")
    credits = models.PositiveBigIntegerField()
    status = models.CharField(max_length=16, default="held", choices=[("held", "已预占"), ("settled", "已结算"), ("released", "已释放")])
    idempotency_key = models.CharField(max_length=160, unique=True)
    created_at = models.DateTimeField(auto_now_add=True)
    settled_at = models.DateTimeField(null=True, blank=True)
    released_at = models.DateTimeField(null=True, blank=True)


class Allocation(UUIDModel):
    reservation = models.ForeignKey(Reservation, on_delete=models.PROTECT, related_name="allocations")
    lot = models.ForeignKey(CreditLot, on_delete=models.PROTECT, related_name="allocations")
    credits = models.PositiveBigIntegerField()
    revenue_cents = models.PositiveBigIntegerField(default=0)

    class Meta:
        constraints = [models.UniqueConstraint(fields=["reservation", "lot"], name="unique_reservation_lot")]


class AppendOnlyQuerySet(models.QuerySet):
    def update(self, **kwargs):
        raise ValidationError("积分流水只能追加，修正请新增补偿或冲销流水。")

    def delete(self):
        raise ValidationError("积分流水不能删除。")


class CreditLedger(UUIDModel):
    tenant = models.ForeignKey(Tenant, on_delete=models.PROTECT, related_name="credit_ledger")
    lot = models.ForeignKey(CreditLot, on_delete=models.PROTECT, null=True, blank=True, related_name="ledger")
    reservation = models.ForeignKey(Reservation, on_delete=models.PROTECT, null=True, blank=True, related_name="ledger")
    order = models.ForeignKey(Order, on_delete=models.PROTECT, null=True, blank=True, related_name="ledger")
    kind = models.CharField(max_length=32)
    delta_available = models.BigIntegerField(default=0)
    delta_reserved = models.BigIntegerField(default=0)
    delta_consumed = models.BigIntegerField(default=0)
    revenue_cents = models.BigIntegerField(default=0)
    event_key = models.CharField(max_length=255, unique=True)
    payload_hash = models.CharField(max_length=64, blank=True, default="")
    actor = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True)
    note = models.TextField(blank=True, default="")
    created_at = models.DateTimeField(auto_now_add=True)
    objects = AppendOnlyQuerySet.as_manager()

    class Meta:
        indexes = [models.Index(fields=["tenant", "created_at"], name="ledger_tenant_created")]

    def save(self, *args, **kwargs):
        if not self._state.adding:
            raise ValidationError("积分流水只能追加，修正请新增补偿或冲销流水。")
        if kwargs.get("force_update"):
            raise ValidationError("积分流水只能追加。")
        kwargs["force_insert"] = True
        return super().save(*args, **kwargs)

    def delete(self, *args, **kwargs):
        raise ValidationError("积分流水不能删除。")


class Refund(UUIDModel):
    order = models.ForeignKey(Order, on_delete=models.PROTECT, related_name="refunds")
    amount_cents = models.PositiveBigIntegerField()
    credits = models.PositiveBigIntegerField()
    status = models.CharField(max_length=16, default="pending", choices=[("pending", "待核验退款"), ("confirmed", "已退款"), ("cancelled", "已撤销申请")])
    reference = models.CharField(max_length=160, unique=True)
    payment_reference = models.CharField(max_length=160, null=True, blank=True, unique=True)
    reason = models.TextField(blank=True, default="")
    actor = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True)
    confirmed_at = models.DateTimeField(null=True, blank=True)
    cancelled_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [models.UniqueConstraint(fields=["order"], condition=Q(status="pending"), name="one_pending_refund_per_order")]


class ProviderSetting(models.Model):
    id = models.PositiveSmallIntegerField(primary_key=True, default=1, editable=False)
    default_recharge_rate = models.DecimalField(max_digits=12, decimal_places=4, default=Decimal("4"), validators=[MinValueValidator(Decimal("0.0001"))])
    default_api_cost_cents = models.DecimalField(max_digits=14, decimal_places=4, default=Decimal("50"), validators=[MinValueValidator(0)])
    standard_credits = models.PositiveBigIntegerField(default=5)
    refined_credits = models.PositiveBigIntegerField(default=15)
    model = models.CharField(max_length=100, default="gpt-image-2.5")
    image_size = models.CharField(max_length=32, default="1024x1536")
    image_quality = models.CharField(max_length=24, default="high")
    cost_version = models.PositiveIntegerField(default=1)
    retention_days = models.PositiveIntegerField(default=30)
    manual_payment_instructions = models.TextField(blank=True, default="")
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            models.CheckConstraint(condition=Q(id=1), name="provider_setting_singleton"),
            models.CheckConstraint(condition=Q(default_recharge_rate__gt=0), name="provider_positive_rate"),
            models.CheckConstraint(condition=Q(default_api_cost_cents__gte=0), name="provider_nonnegative_cost"),
        ]

    def save(self, *args, **kwargs):
        self.pk = 1
        return super().save(*args, **kwargs)


class AuditEvent(UUIDModel):
    tenant = models.ForeignKey(Tenant, on_delete=models.SET_NULL, null=True, blank=True, related_name="audit_events")
    actor = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True)
    action = models.CharField(max_length=100)
    object_type = models.CharField(max_length=100)
    object_id = models.CharField(max_length=160)
    metadata = models.JSONField(default=dict, blank=True)
    ip = models.CharField(max_length=64, blank=True, default="")
    created_at = models.DateTimeField(auto_now_add=True)


class MemberInvitation(UUIDModel):
    tenant = models.ForeignKey(Tenant, on_delete=models.CASCADE, related_name="invitations")
    email = models.EmailField(max_length=150)
    role = models.CharField(max_length=20, choices=TenantMember.Role.choices, default="operator")
    token_hash = models.CharField(max_length=64, unique=True)
    expires_at = models.DateTimeField()
    accepted_at = models.DateTimeField(null=True, blank=True)
    created_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="studio_invitations")
    created_at = models.DateTimeField(auto_now_add=True)


from .support_models import SupportTicket
