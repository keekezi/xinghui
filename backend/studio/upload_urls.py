from django.urls import path
from . import views_uploads as uploads

urlpatterns = [
    path("uploads", uploads.create_upload),
    path("uploads/<uuid:pk>", uploads.upload_status),
    path("uploads/<uuid:pk>/parts/<int:index>", uploads.upload_part),
    path("uploads/<uuid:pk>/complete", uploads.complete_upload),
]
