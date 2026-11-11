from django.urls import path
from .helpers import PHOTO_ROLES,api
from .models import Job
from .models import live_media


@api(["GET"],roles=PHOTO_ROLES)
def notices(request):
    jobs=Job.objects.filter(live_media("asset__"), tenant=request.tenant,created_by=request.user,
                            project__archived=False,deleted_at=None,asset__deleted_at=None,
                            status__in=["succeeded","failed","cancelled"],finished_at__isnull=False)
    rows=jobs.order_by("-finished_at","-pk").values("id","asset__filename","project_id","status","error_code","finished_at")[:30]
    return {"items":[{"job":str(r["id"]),"project":str(r["project_id"]),"file":r["asset__filename"],
            "state":r["status"],"fallback":r["error_code"]=="cloud_quality_fallback",
            "at":r["finished_at"].isoformat()} for r in rows]}


urlpatterns=[path("notifications",notices)]
