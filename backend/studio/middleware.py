from django.http import JsonResponse
class RequestGuardMiddleware:
    def __init__(self,get_response): self.get_response=get_response
    def __call__(self,request):
        try: length=int(request.META.get("CONTENT_LENGTH") or 0)
        except ValueError: return JsonResponse({"error":{"code":"invalid_length","message":"请求长度无效"}},status=400)
        if length>105*1024*1024: return JsonResponse({"error":{"code":"too_large","message":"每次上传总大小不能超过100MB"}},status=413)
        return self.get_response(request)
class ResponseSecurityMiddleware:
    def __init__(self,get_response): self.get_response=get_response
    def __call__(self,request):
        response=self.get_response(request)
        response["X-Content-Type-Options"]="nosniff"
        response["X-Frame-Options"]="DENY"
        response["Referrer-Policy"]="same-origin"
        response["Permissions-Policy"]="camera=(), microphone=(), geolocation=()"
        response["Content-Security-Policy"]="default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'"
        if request.path.startswith("/api/"): response["Cache-Control"]="no-store"
        return response
