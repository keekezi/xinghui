"""Read-only production acceptance after deployment; no image jobs or financial writes."""
import argparse
import hashlib
import http.cookiejar
import json
import re
import socket
import urllib.request
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

def check(value, message):
    if not value:
        raise RuntimeError(message)

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--credentials", default="backend/runtime/正式管理员凭据.txt")
    parser.add_argument("--require-manual", action="store_true")
    args = parser.parse_args()
    credentials = json.loads((ROOT / args.credentials).read_text(encoding="utf-8-sig"))
    base = credentials["url"].rstrip("/")
    check(base == "https://image.fatesage.cn", "Unexpected production origin; verification stopped")
    addresses = sorted({item[4][0] for item in socket.getaddrinfo("image.fatesage.cn", 443, type=socket.SOCK_STREAM)})
    check(addresses == ["39.107.85.8"], "Production DNS does not point solely to the authorized server")
    jar = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
    csrf = ""
    def request(path, data=None, raw=False):
        headers = {"Accept": "application/json"}
        payload = None
        if data is not None:
            payload = json.dumps(data).encode()
            headers.update({"Content-Type": "application/json", "X-CSRFToken": csrf, "Referer": base + "/"})
        with opener.open(urllib.request.Request(base + path, data=payload, headers=headers), timeout=35) as response:
            body = response.read()
            return (response.headers, body) if raw else json.loads(body)
    health = request("/api/health")
    check(health.get("ok") and health.get("brand") == "星绘-image" and health.get("preview") is False, "Production health or preview mode mismatch")
    anonymous = request("/api/bootstrap")
    check(anonymous["user"] is None, "Unexpected existing session")
    check(anonymous["settings"]["model"] == "星际思维-星绘-flash", "Public model label mismatch")
    check("gpt-image" not in json.dumps(anonymous), "Supplier route exposed in anonymous bootstrap")
    check(all(not item["prompt"] for item in anonymous["templates"]), "Anonymous template prompt disclosure")
    index_headers, index = request("/", raw=True)
    check("text/html" in index_headers.get("Content-Type", ""), "Published entry point is not HTML")
    check(index == (ROOT / "frontend/dist/index.html").read_bytes(), "Published entry point differs from the final build")
    published_assets = {}
    for asset in re.findall(r'(?:src|href)="(/assets/[^"?]+\.(?:js|css))"', index.decode("utf-8")):
        _, content = request(asset, raw=True)
        local = ROOT / "frontend/dist" / asset.lstrip("/")
        digest = hashlib.sha256(content).hexdigest()
        check(local.is_file() and digest == hashlib.sha256(local.read_bytes()).hexdigest(), "Published asset mismatch: " + asset)
        published_assets[asset] = digest
    check(any(name.endswith(".js") for name in published_assets) and any(name.endswith(".css") for name in published_assets), "Final frontend assets were not verified")
    csrf = anonymous["csrf_token"]
    auth = request("/api/auth/login", {"email": credentials["email"], "password": credentials["password"]})
    csrf = auth["csrf_token"]
    check(auth["user"]["is_staff"], "Production administrator role missing")
    check(auth["wallet"] == {"available":100000,"reserved":0,"consumed":0}, "Initial administrator balance mismatch")
    check(auth["stats"]["projects"] == auth["stats"]["assets"] == auth["stats"]["jobs"] == 0, "Local test data was unexpectedly imported")
    wallet = request("/api/wallet")
    grants = [item for item in wallet["ledger"] if item["kind"] == "grant"]
    check(len(grants) == 1 and grants[0]["delta_available"] == 100000, "Administrator grant is missing or duplicated")
    overview = request("/api/admin/overview")
    summary = overview["summary"]
    operations = overview["operations"]
    check(operations["tenant_count"] == operations["active_tenant_count"] == 1 and len(overview["tenants"]) == 1, "Production should contain only the new platform workspace")
    check(not overview["recent_jobs"], "Production contains unexpected image tasks")
    for name in ("paying_tenant_count", "pending_orders", "pending_refunds", "running_jobs", "unknown_jobs", "failed_jobs"):
        check(operations[name] == 0, "Unexpected initial business data: " + name)
    for name in ("cash_received_cents","cash_refunded_cents","cash_net_cents","recognized_revenue_cents","api_cost_cents","api_call_count"):
        check(Decimal(str(summary[name])) == 0, "Unexpected initial cash/cost value: " + name)
    headers, body = request("/brand/xinghui-image-painted-256.webp", raw=True)
    check("image/webp" in headers.get("Content-Type",""), "Logo MIME mismatch")
    expected = ROOT / "frontend/public/brand/xinghui-image-painted-256.webp"
    check(hashlib.sha256(body).hexdigest() == hashlib.sha256(expected.read_bytes()).hexdigest(), "Published logo differs from approved asset")
    session_cookies = [cookie for cookie in jar if cookie.name == "sessionid"]
    check(bool(session_cookies) and all(cookie.secure for cookie in session_cookies), "Session is missing Secure")
    check(all(cookie.has_nonstandard_attr("HttpOnly") for cookie in session_cookies), "Session is missing HttpOnly")
    manual = None
    if args.require_manual:
        pdf_headers, pdf = request("/docs/xinghui-image-guide.pdf", raw=True)
        check(pdf.startswith(b"%PDF-") and "application/pdf" in pdf_headers.get("Content-Type",""), "Public guide is unavailable or not a PDF")
        local_pdf = ROOT / "frontend/public/docs/xinghui-image-guide.pdf"
        check(hashlib.sha256(pdf).hexdigest() == hashlib.sha256(local_pdf.read_bytes()).hexdigest(), "Published guide differs from reviewed PDF")
        manual = {"bytes":len(pdf),"sha256":hashlib.sha256(pdf).hexdigest()}
    report = {
        "completed_at":datetime.now(timezone.utc).isoformat(),"base_url":base,"passed":True,
        "resolved_addresses":addresses,"tls_certificate_verified":True,
        "health":health,"administrator_login":True,"wallet":auth["wallet"],
        "single_grant":True,"initial_cash_revenue_cents":0,"initial_model_calls":0,
        "initial_workspace_count":operations["tenant_count"],
        "no_local_business_data_imported":True,"categories":len(anonymous["catalog"]["categories"]),
        "styles":sum(len(c["styles"]) for c in anonymous["catalog"]["categories"]),
        "templates":len(anonymous["templates"]),"secure_session_cookie":True,"http_only_session_cookie":True,
        "frontend_assets":published_assets,"frontend_index_sha256":hashlib.sha256(index).hexdigest(),
        "approved_logo_sha256":hashlib.sha256(body).hexdigest(),"manual":manual,
        "new_image_jobs":0,"financial_writes":0,
    }
    request("/api/auth/logout", {})
    output = ROOT / "docs/验收/20261109-正式上线/公网独立验收.json"
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf-8")
    print(json.dumps(report,ensure_ascii=False,indent=2))

if __name__ == "__main__":
    main()
