from django.db import transaction
from django.urls import path
from django.utils import timezone
from .helpers import api, audit, body, ApiError, text, get_tenant, mark_throttle, check_throttle
from .support_models import SupportTicket


def visible(request):
    if request.user.is_staff:
        return SupportTicket.objects.all()
    return SupportTicket.objects.filter(tenant=get_tenant(request), author=request.user)


def public(ticket):
    return {"id":str(ticket.pk), "subject":ticket.subject, "language":ticket.language,
            "closed":ticket.closed,"updated_at":ticket.updated_at.isoformat(),
            "discussion":ticket.discussion}


def message(value,staff=False):
    return {"text":text(value,"说明",1200,True),"staff":staff,"time":timezone.now().isoformat()}


@api(["GET","POST"])
def tickets(request):
    if request.method=="GET":
        return {"tickets":[public(t) for t in visible(request).order_by("closed","-updated_at")[:100]]}
    tenant=get_tenant(request)
    data=body(request)
    lang=data.get("language")
    if lang not in ("ja","zh-CN"):
        raise ApiError("language","请选择语言")
    key=check_throttle(request,"support.create",8,15,str(request.user.pk))
    with transaction.atomic():
        t=SupportTicket.objects.create(tenant=tenant,author=request.user,subject=text(data.get("subject"),"标题",100,True),
                                       discussion=[message(data.get("text"))],language=lang)
        mark_throttle(request,"support.create",key)
        audit(request,"support.create",t,tenant)
    return public(t)


@api(["POST"])
@transaction.atomic
def reply(request,pk):
    t=visible(request).select_for_update().get(pk=pk)
    data=body(request)
    if data.get("action")=="close":
        t.closed=True
    else:
        if t.closed or len(t.discussion)>=100:
            raise ApiError("ticket_closed","此工单已结束，请新建工单。",409)
        key=check_throttle(request,"support.reply",20,15,str(request.user.pk))
        t.discussion.append(message(data.get("text"),request.user.is_staff))
        mark_throttle(request,"support.reply",key)
    t.save()
    audit(request,"support.update",t,t.tenant,{"closed":t.closed})
    return public(t)


urlpatterns=[path("support",tickets),path("support/<uuid:pk>",reply)]
