import ipaddress
import os
os.environ.setdefault("DJANGO_SETTINGS_MODULE","config.settings")
from config.wsgi import application
from waitress import serve
if __name__=="__main__":
    proxy=os.getenv("TRUSTED_PROXY_IP","").strip()
    options={}
    if proxy:
        ipaddress.ip_address(proxy)  # 不接受星号；只信任显式配置的代理IP。
        options={"trusted_proxy":proxy,"trusted_proxy_count":1,
                 "trusted_proxy_headers":{"x-forwarded-proto","x-forwarded-for"},
                 "clear_untrusted_proxy_headers":True}
    serve(application,host=os.getenv("BIND_HOST","127.0.0.1"),port=int(os.getenv("PORT","8790")),
          threads=8,max_request_body_size=105*1024*1024,expose_tracebacks=False,**options)

