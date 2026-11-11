from datetime import timedelta
from django.db.models import Count, F, Q
from django.db.models.functions import TruncDate
from django.utils import timezone
from .models import Project,Asset,Job,Order,AuditEvent,UploadSession,live_media
from .helpers import api,get_tenant,PHOTO_ROLES,FINANCE_ROLES
from .serializers import project_data,with_project_stats,job_data
from .views_assets import storage_used

@api(["GET"])
def dashboard(request):
    tenant=get_tenant(request)
    role=request.studio_member.role
    projects=Project.objects.filter(tenant=tenant,archived=False)
    jobs=Job.objects.filter(live_media("asset__"),tenant=tenant,deleted_at=None,asset__deleted_at=None,project__archived=False)
    stats=projects.aggregate(projects=Count("pk"),active_projects=Count("pk",filter=Q(status="active")),
        ready_projects=Count("pk",filter=Q(status="ready")),delivered_projects=Count("pk",filter=Q(status="delivered")),
        overdue_projects=Count("pk",filter=Q(delivery_date__lt=timezone.localdate())&~Q(status="delivered")))
    stats.update(jobs.aggregate(queued=Count("pk",filter=Q(status="queued")),
        processing=Count("pk",filter=Q(status="processing")),unknown=Count("pk",filter=Q(status="unknown")),
        pending_review=Count("pk",filter=Q(status="succeeded",review_status="pending")),
        rework=Count("pk",filter=Q(status="succeeded",review_status="rework")),
        approved=Count("pk",filter=Q(status="succeeded",review_status="approved")&~Q(output="")),
        failed=Count("pk",filter=Q(status="failed"))))
    stats.update(assets=Asset.objects.filter(live_media(),tenant=tenant,deleted_at=None).count(),
        storage_used_bytes=storage_used(tenant),storage_limit_bytes=tenant.storage_quota_mb()*1024*1024,
        pending_orders=Order.objects.filter(tenant=tenant,status="pending").count() if role in FINANCE_ROLES else 0)
    can_view=role in PHOTO_ROLES
    today = timezone.localdate()
    start = today - timedelta(days=6)
    counts = dict(jobs.filter(status="succeeded", finished_at__date__gte=start).exclude(error_code="cloud_quality_fallback").annotate(day=TruncDate("finished_at")).values("day").annotate(n=Count("pk")).values_list("day", "n"))
    days = [start + timedelta(days=i) for i in range(7)]
    exports = AuditEvent.objects.filter(tenant=tenant, action="job.export", created_at__date=today)
    asset_ids=set()
    for ids in exports.values_list("metadata__asset_ids",flat=True).iterator():
        if isinstance(ids,list): asset_ids.update(i for i in ids if isinstance(i,str))
    stats["exported_today"]=len(asset_ids)
    queue = with_project_stats(projects.exclude(status="delivered")).select_related("created_by").order_by(F("delivery_date").asc(nulls_last=True), "-created_at")[:12]
    schedule = [dict(project_data(p),owner=p.created_by.first_name or p.created_by.username) for p in queue] if can_view else []
    sessions = UploadSession.objects.filter(tenant=tenant, user=request.user, project__archived=False, asset__isnull=True, expires_at__gt=timezone.now()).order_by("-expires_at")[:5]
    uploads = [{"project_id":str(row.project_id),"filename":row.filename} for row in sessions] if can_view else []
    return {"uploads":uploads,"summary":stats, "schedule":schedule, "daily":[{"date":d.isoformat(),"count":counts.get(d,0)} for d in days],
        "recent_projects":[project_data(p) for p in with_project_stats(projects).order_by("-created_at")[:8]] if can_view else [],
        "recent_jobs":[job_data(j) for j in jobs.select_related("asset","tenant").order_by("-created_at")[:8]] if can_view else []}
