import hashlib
import secrets
from datetime import timedelta
from django.conf import settings
from django.contrib.auth import authenticate,login,logout,update_session_auth_hash,get_user_model
from django.contrib.auth.password_validation import validate_password
from django.core.validators import validate_email
from django.db import transaction
from django.middleware.csrf import get_token
from django.utils import timezone
from .models import *
from .helpers import *
from .serializers import *
from .catalog import public_catalog,active_category_keys
from .billing import ensure_wallet,grant_credits,expire_credits,activate_due_memberships

def bootstrap_payload(request):
    s=ProviderSetting.objects.get(pk=1)
    data={"user":None,"csrf_token":get_token(request),"tenants":[],"active_tenant":None,"wallet":None,"catalog":public_catalog(),
          "templates":[template_data(t,s) for t in RecipeTemplate.objects.filter(status="published",category__in=active_category_keys()).order_by("category","tier","style_key")],
          "plans":[{"code":p.code,"name":p.name,"price_cents":p.price_cents,"credits":p.credits,"seats":p.seats,"concurrency":p.concurrency,"storage_mb":p.storage_mb,"features":p.features} for p in Plan.objects.filter(is_active=True).order_by("price_cents")],
          "settings":settings_data(s),"stats":{"projects":0,"assets":0,"jobs":0,"succeeded":0,"approved":0},"is_preview":settings.LOCAL_PREVIEW}
    if not request.user.is_authenticated:
        for t in data["templates"]: t["prompt"]=""
        return data
    data["user"]=user_data(request.user)
    memberships=list(TenantMember.objects.select_related("tenant").filter(user=request.user,tenant__is_active=True).order_by("created_at"))
    data["tenants"]=[{"id":uid(m.tenant_id),"name":m.tenant.name,"role":m.role} for m in memberships]
    member=next((m for m in memberships if str(m.tenant_id)==request.session.get("tenant_id")),memberships[0] if memberships else None)
    if member:
        tenant=member.tenant
        request.session["tenant_id"]=str(tenant.pk)
        activate_due_memberships()
        expire_credits(tenant)
        tenant.refresh_from_db()
        data["active_tenant"]=tenant_data(tenant,member.role)
        data["wallet"]=wallet_data(ensure_wallet(tenant))
        data["stats"]={"projects":Project.objects.filter(tenant=tenant,archived=False).count(),"assets":Asset.objects.filter(tenant=tenant,deleted_at=None).count(),"jobs":Job.objects.filter(tenant=tenant,deleted_at=None).count(),"succeeded":Job.objects.filter(tenant=tenant,deleted_at=None,status="succeeded").count(),"approved":Job.objects.filter(tenant=tenant,deleted_at=None,review_status="approved").count()}
    return data

@api(["GET"],auth=False)
def bootstrap(request): return bootstrap_payload(request)

@api(["POST"],auth=False)
def register(request):
    data=body(request)
    email=text(data.get("email"),"邮箱",150,True).lower()
    validate_email(email)
    name=text(data.get("name"),"姓名",50,True)
    studio_name=text(data.get("studio_name"),"影楼名称",100,True)
    password=data.get("password","")
    if not isinstance(password,str) or len(password)>128: raise ApiError("password_invalid","密码格式不正确")
    validate_password(password)
    if data.get("terms_accepted") is not True: raise ApiError("terms_required","请确认服务条款与照片处理授权")
    key=check_throttle(request,"register_attempt",5,1440)
    mark_throttle(request,"register_attempt",key)
    with transaction.atomic():
        user=get_user_model().objects.create_user(username=email,email=email,password=password,first_name=name)
        s=ProviderSetting.objects.get(pk=1)
        tenant=Tenant.objects.create(name=studio_name,owner=user,recharge_rate=s.default_recharge_rate,plan_code="trial",plan_expires_at=timezone.now()+timedelta(days=7))
        TenantMember.objects.create(tenant=tenant,user=user,role="owner")
        ensure_wallet(tenant)
        grant_credits(tenant,30,"trial",expires_at=timezone.now()+timedelta(days=7),event_key="signup:"+str(tenant.pk),actor=user,note="新影楼试用额度，7天有效")
    login(request,user)
    request.session["tenant_id"]=str(tenant.pk)
    audit(request,"tenant.register",tenant,tenant)
    return bootstrap_payload(request)

@api(["POST"],auth=False)
def sign_in(request):
    data=body(request)
    email=text(data.get("email"),"邮箱",150,True).lower()
    password=data.get("password","")
    if not isinstance(password,str) or len(password)>128: raise ApiError("credentials_invalid","邮箱或密码不正确",401)
    key=check_throttle(request,"login_failed",8,15,email)
    global_key=check_throttle(request,"login_ip_failed",40,15)
    user=authenticate(request,username=email,password=password)
    if user is None:
        mark_throttle(request,"login_failed",key)
        mark_throttle(request,"login_ip_failed",global_key)
        raise ApiError("credentials_invalid","邮箱或密码不正确",401)
    login(request,user)
    audit(request,"auth.login")
    return bootstrap_payload(request)

@api(["POST"])
def sign_out(request):
    audit(request,"auth.logout")
    logout(request)
    return {"ok":True}
@api(["POST"])
def change_password(request):
    data=body(request)
    if not request.user.check_password(data.get("current_password","")): raise ApiError("wrong_password","当前密码不正确")
    password=data.get("new_password","")
    if not isinstance(password,str) or len(password)>128: raise ApiError("password_invalid","密码格式不正确")
    validate_password(password,user=request.user)
    request.user.set_password(password);request.user.save(update_fields=["password"])
    update_session_auth_hash(request,request.user)
    audit(request,"auth.password_changed")
    return {"ok":True}
@api(["POST"])
def tenant_switch(request):
    data=body(request)
    member=TenantMember.objects.get(tenant_id=data.get("tenant_id"),user=request.user,tenant__is_active=True)
    request.session["tenant_id"]=str(member.tenant_id)
    return bootstrap_payload(request)

@api(["GET"])
def team(request):
    tenant=get_tenant(request)
    rows=TenantMember.objects.select_related("user").filter(tenant=tenant).order_by("created_at")
    invitations=MemberInvitation.objects.filter(tenant=tenant,accepted_at=None,expires_at__gt=timezone.now()) if request.studio_member.role in MANAGER_ROLES else []
    return {"members":[{"id":uid(m.pk),"user_id":m.user_id,"name":m.user.first_name,"email":m.user.email,"role":m.role} for m in rows],
            "invitations":[{"id":uid(i.pk),"email":i.email,"role":i.role,"expires_at":iso(i.expires_at)} for i in invitations],"limits":{"seats":tenant.seat_limit,"used":rows.count()}}
@api(["POST"],roles=MANAGER_ROLES)
def invite_member(request):
    data=body(request);tenant=request.tenant
    email=text(data.get("email"),"邮箱",150,True).lower();validate_email(email)
    role=data.get("role","operator")
    if role not in ("admin","operator","reviewer","billing"): raise ApiError("invalid_role","成员角色无效")
    if role=="admin" and request.studio_member.role!="owner": raise ApiError("permission_denied","只有负责人可邀请管理员",403)
    with transaction.atomic():
        Tenant.objects.select_for_update().get(pk=tenant.pk)
        if TenantMember.objects.filter(tenant=tenant).count()>=tenant.seat_limit: raise ApiError("seat_limit","已达到当前成员席位上限")
        if TenantMember.objects.filter(tenant=tenant,user__email=email).exists(): raise ApiError("already_member","该用户已加入影楼")
        token=secrets.token_urlsafe(32)
        inv=MemberInvitation.objects.create(tenant=tenant,email=email,role=role,token_hash=hashlib.sha256(token.encode()).hexdigest(),expires_at=timezone.now()+timedelta(days=3),created_by=request.user)
    audit(request,"team.invite",inv,tenant,{"email":email,"role":role})
    return {"invite_url":request.build_absolute_uri("/#/join?token="+token),"expires_at":iso(inv.expires_at)}
@api(["POST"])
def accept_invite(request):
    token=text(body(request).get("token"),"邀请令牌",200,True)
    with transaction.atomic():
        inv=MemberInvitation.objects.select_for_update().select_related("tenant").get(token_hash=hashlib.sha256(token.encode()).hexdigest())
        tenant=Tenant.objects.select_for_update().get(pk=inv.tenant_id)
        if not tenant.is_active or inv.expires_at<=timezone.now() or inv.accepted_at: raise ApiError("invite_expired","邀请已过期或已使用")
        if request.user.email.lower()!=inv.email.lower(): raise ApiError("invite_email","请使用收到邀请的邮箱登录",403)
        if TenantMember.objects.filter(tenant=tenant).count()>=tenant.seat_limit: raise ApiError("seat_limit","影楼成员席位已满")
        TenantMember.objects.get_or_create(tenant=tenant,user=request.user,defaults={"role":inv.role})
        inv.accepted_at=timezone.now();inv.save(update_fields=["accepted_at"])
        request.session["tenant_id"]=str(tenant.pk)
    audit(request,"team.accept",inv,tenant)
    return bootstrap_payload(request)
@api(["PATCH","DELETE"],roles=MANAGER_ROLES)
@transaction.atomic
def member_detail(request,pk):
    Tenant.objects.select_for_update().get(pk=request.tenant.pk)
    member=TenantMember.objects.get(pk=pk,tenant=request.tenant)
    if member.role=="owner" or member.user_id==request.user.pk: raise ApiError("protected_member","不能在此修改负责人或自己的权限")
    if request.studio_member.role!="owner" and member.role=="admin": raise ApiError("permission_denied","只有负责人可以调整管理员",403)
    if request.method=="DELETE":
        audit(request,"team.remove",member,request.tenant);member.delete();return {"ok":True}
    role=body(request).get("role")
    if role not in ("admin","operator","reviewer","billing"): raise ApiError("invalid_role","角色无效")
    if role=="admin" and request.studio_member.role!="owner": raise ApiError("permission_denied","只有负责人可设置管理员",403)
    member.role=role;member.save(update_fields=["role"])
    if role not in PHOTO_ROLES: Project.objects.filter(tenant=request.tenant,assignee=member).update(assignee=None)
    audit(request,"team.role",member,request.tenant,{"role":role})
    return {"ok":True}
