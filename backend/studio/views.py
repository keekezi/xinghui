import mimetypes
from pathlib import Path
from django.conf import settings
from django.http import FileResponse,HttpResponse,Http404
from .helpers import api
from .branding import BRAND_NAME
@api(["GET"],auth=False)
def health(request):
    return {"ok":True,"app":"xinghui-studio","brand":BRAND_NAME,"version":"0.2.0","preview":settings.LOCAL_PREVIEW}
def app_shell(request,path=""):
    if request.method not in ("GET","HEAD"): return HttpResponse(status=405)
    root=settings.FRONTEND_DIST.resolve()
    if path and "." in Path(path).name:
        target=(root/path).resolve()
        if not target.is_relative_to(root) or any(p.startswith(".") for p in Path(path).parts) or (path != "downloads/xinghui-desktop.zip" and target.suffix not in (".js",".css",".svg",".png",".jpg",".jpeg",".webp",".ico",".woff",".woff2",".ttf",".json",".txt",".pdf")):
            raise Http404()
        if not target.is_file(): raise Http404()
        response=FileResponse(target.open("rb"),content_type=mimetypes.guess_type(target.name)[0] or "application/octet-stream")
        response["Cache-Control"]="public, max-age=31536000, immutable" if path.startswith("assets/") else "public, max-age=3600"
        return response
    index=root/"index.html"
    if not index.exists(): return HttpResponse("前端正在构建，请稍后刷新。",content_type="text/plain; charset=utf-8",status=503)
    response=FileResponse(index.open("rb"),content_type="text/html; charset=utf-8")
    response["Cache-Control"]="no-cache"
    return response
