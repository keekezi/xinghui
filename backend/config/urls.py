from django.urls import include, re_path
from studio.views import app_shell
urlpatterns = [re_path(r"^api/",include("studio.urls")),re_path(r"^(?P<path>.*)$",app_shell)]
