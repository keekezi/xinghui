import hashlib
import json
import logging
import math
from datetime import timedelta
from decimal import Decimal, InvalidOperation
from functools import wraps
from django.core.exceptions import ValidationError, ObjectDoesNotExist
from django.db import IntegrityError, OperationalError
from django.http import JsonResponse, Http404
from django.utils import timezone
from .models import Tenant, TenantMember, AuditEvent

logger = logging.getLogger("studio.api")
class ApiError(Exception):
    def __init__(self, code, message, status=400):
        self.code, self.message, self.status = code, message, status
        super().__init__(message)

def error_response(code, message, status=400):
    return JsonResponse({"error":{"code":code,"message":message}},status=status,json_dumps_params={"ensure_ascii":False})
def csrf_failure(request, reason=""):
    return error_response("csrf_failed","会话验证已更新，请刷新页面后重试",403)
def body(request):
    if request.content_type != "application/json":
        raise ApiError("invalid_content_type","请使用JSON提交")
    try: value=json.loads(request.body or b"{}")
    except (ValueError,UnicodeDecodeError): raise ApiError("invalid_json","请求格式不正确")
    if not isinstance(value,dict): raise ApiError("invalid_json","请求应为一个对象")
    return value
def text(value, name, maximum=200, required=False):
    if value is None: value=""
    if not isinstance(value,str): raise ApiError("invalid_field",name+"格式不正确")
    value=value.strip()
    if required and not value: raise ApiError("missing_field","请填写"+name)
    if len(value)>maximum: raise ApiError("field_too_long",name+"过长")
    if any(ord(c)<32 and c not in "\n\t" for c in value): raise ApiError("invalid_field",name+"含无效字符")
    return value
def integer(value,name,minimum=0,maximum=100000000):
    if isinstance(value,bool) or isinstance(value,float) or value is None: raise ApiError("invalid_number",name+"必须为整数")
    try:
        result=int(value)
        if str(result)!=str(value).strip(): raise ValueError()
    except (ValueError,TypeError): raise ApiError("invalid_number",name+"必须为整数")
    if not minimum<=result<=maximum: raise ApiError("number_range",name+"超出允许范围")
    return result
def decimal_value(value,name,minimum="0",maximum="1000000",places=4):
    try: result=Decimal(str(value))
    except (InvalidOperation,ValueError,TypeError): raise ApiError("invalid_number",name+"格式不正确")
    if not result.is_finite() or result<Decimal(minimum) or result>Decimal(maximum):
        raise ApiError("number_range",name+"超出允许范围")
    if result.as_tuple().exponent < -places: raise ApiError("number_precision",name+"小数位过多")
    return result
def boolean(value,name):
    if not isinstance(value,bool): raise ApiError("invalid_boolean",name+"必须为布尔值")
    return value
def get_tenant(request):
    selected=request.session.get("tenant_id")
    member=TenantMember.objects.select_related("tenant").filter(user=request.user,tenant__is_active=True)
    if selected: member=member.filter(tenant_id=selected)
    found=member.order_by("created_at").first()
    if not found: raise ApiError("tenant_required","请加入有效的影楼空间",403)
    request.studio_member=found
    return found.tenant
def require_role(request,roles):
    tenant=get_tenant(request)
    if request.studio_member.role not in roles: raise ApiError("permission_denied","当前角色没有此操作权限",403)
    if request.method not in ("GET","HEAD","OPTIONS"):
        from .billing import ensure_wallet
        ensure_wallet(tenant)
        tenant.refresh_from_db()
    if request.method not in ("GET","HEAD","OPTIONS") and request.studio_member.role!="owner" and not request.user.is_staff:
        active_ids=list(TenantMember.objects.filter(tenant=tenant).exclude(role="owner").order_by("created_at","id").values_list("id",flat=True)[:max(0,tenant.seat_limit-1)])
        if request.studio_member.pk not in active_ids:
            raise ApiError("seat_inactive","当前席位已超出套餐额度，请联系影楼负责人调整成员或续费",403)
    return tenant
def audit(request,action,obj=None,tenant=None,metadata=None):
    return AuditEvent.objects.create(tenant=tenant,actor=request.user if request.user.is_authenticated else None,action=action,object_type=type(obj).__name__ if obj else "",object_id=str(obj.pk) if obj else "",metadata=metadata or {},ip=request.META.get("REMOTE_ADDR","")[:64])
def throttle_key(request,scope,identifier=""):
    return hashlib.sha256((scope+"|"+request.META.get("REMOTE_ADDR","")+"|"+identifier).encode()).hexdigest()
def check_throttle(request,scope,limit=8,minutes=15,identifier=""):
    key=throttle_key(request,scope,identifier)
    if AuditEvent.objects.filter(action=scope,object_id=key,created_at__gte=timezone.now()-timedelta(minutes=minutes)).count()>=limit:
        raise ApiError("rate_limited","操作过于频繁，请稍后重试",429)
    return key
def mark_throttle(request,scope,key):
    AuditEvent.objects.create(action=scope,object_type="security",object_id=key,metadata={},ip=request.META.get("REMOTE_ADDR","")[:64])
def api(methods,auth=True,roles=None,staff=False):
    def outer(fn):
        @wraps(fn)
        def inner(request,*args,**kwargs):
            if request.method not in methods: return error_response("method_not_allowed","不支持此操作",405)
            if auth and not request.user.is_authenticated: return error_response("login_required","请先登录",401)
            if staff and not request.user.is_staff: return error_response("permission_denied","需要平台管理员权限",403)
            try:
                if roles: request.tenant=require_role(request,roles)
                result=fn(request,*args,**kwargs)
                if isinstance(result,dict): return JsonResponse(result,json_dumps_params={"ensure_ascii":False})
                return result
            except ApiError as e: return error_response(e.code,e.message,e.status)
            except (Http404,ObjectDoesNotExist): return error_response("not_found","记录不存在或无权访问",404)
            except ValidationError as e: return error_response("validation_error","；".join(e.messages)[:300],400)
            except IntegrityError: return error_response("conflict","记录已存在或操作发生冲突，请刷新后重试",409)
            except OperationalError: return error_response("temporarily_busy","服务暂时繁忙，请稍后重试",503)
            except Exception as e:
                from .billing import BillingError
                if isinstance(e,BillingError):
                    return error_response(getattr(e,"code","billing_error"),str(e),409)
                logger.error("API failed route=%s exception=%s",request.path,type(e).__name__)
                return error_response("internal_error","服务处理异常，操作未确认，请稍后查询状态",500)
        return inner
    return outer
PHOTO_ROLES=("owner","admin","operator","reviewer")
OPERATOR_ROLES=("owner","admin","operator")
MANAGER_ROLES=("owner","admin")
FINANCE_ROLES=("owner","admin","billing")
