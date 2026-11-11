from django.conf import settings
from django.db import models
import uuid


class SupportTicket(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    tenant = models.ForeignKey("studio.Tenant", on_delete=models.CASCADE)
    author = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT)
    language = models.CharField(max_length=8)
    subject = models.CharField(max_length=100)
    discussion = models.JSONField(default=list)
    closed = models.BooleanField(default=False)
    updated_at = models.DateTimeField(auto_now=True)
