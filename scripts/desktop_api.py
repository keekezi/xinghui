"""Windows 上传与交付助手使用的 V1 客户端，只依赖 Python 标准库。"""
import hashlib
from http.cookiejar import CookieJar
import json
import shutil
import tempfile
import time
import uuid
import zipfile
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import build_opener, HTTPCookieProcessor, HTTPRedirectHandler, ProxyHandler, Request


PRODUCTION = "https://image.fatesage.cn"
SCHEMA = "xinghui.print-handoff/v1"
LIMIT = 50 * 1024 * 1024


class ApiError(Exception):
    def __init__(self, message, status=0):
        super().__init__(message)
        self.status = status


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def sha_file(path):
    with Path(path).open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def verified_origin(url):
    parsed = urlsplit(url.rstrip("/"))
    if parsed.username or parsed.password or parsed.path or parsed.query or parsed.fragment:
        raise ValueError("服务地址必须为星绘正式站或本机测试地址")
    local = parsed.hostname in ("localhost", "127.0.0.1", "::1") and parsed.scheme in ("http","https")
    if url.rstrip("/") != PRODUCTION and not local:
        raise ValueError("仅允许星绘 HTTPS 正式站或本机测试地址")
    return parsed.geturl()


def check_input(path):
    if path.suffix.lower() not in (".jpg",".jpeg",".png",".webp") or not 0 < path.stat().st_size <= LIMIT:
        raise ValueError("请选择 50MiB 以内的 JPEG、PNG 或 WebP 照片")
    with path.open("rb") as f:
        header = f.read(16)
    if not (header.startswith(b"\xff\xd8\xff") or header.startswith(b"\x89PNG\r\n\x1a\n")
            or (header[:4] == b"RIFF" and header[8:12] == b"WEBP")):
        raise ValueError("文件不是支持的照片格式")


def jpeg_dimensions(stream):
    if stream.read(2)!=b"\xff\xd8":
        raise ValueError("交付文件缺少 JPEG 图像头")
    for _ in range(4096):
        if stream.read(1)!=b"\xff":
            break
        marker=stream.read(1)
        while marker==b"\xff":
            marker=stream.read(1)
        if not marker or marker in (b"\xda",b"\xd9"):
            break
        length=int.from_bytes(stream.read(2),"big")
        if length<2:
            break
        segment=stream.read(length-2)
        if len(segment)!=length-2:
            break
        if marker[0] in (0xC0,0xC1,0xC2,0xC3,0xC5,0xC6,0xC7,0xC9,0xCA,0xCB,0xCD,0xCE,0xCF) and len(segment)>=6:
            height=int.from_bytes(segment[1:3],"big")
            width=int.from_bytes(segment[3:5],"big")
            if width>0 and height>0:
                return width,height
    raise ValueError("无法确认交付 JPEG 的实际像素尺寸")


class DesktopClient:
    def __init__(self, origin=PRODUCTION):
        self.origin=verified_origin(origin)
        self.cookies=CookieJar()
        proxy=[] if self.origin==PRODUCTION else [ProxyHandler({})]
        self.opener=build_opener(*proxy, HTTPCookieProcessor(self.cookies), NoRedirect())
        self.csrf=""

    def request(self, route, method="GET", payload=None, chunk=None, digest=None, output=None):
        if not route.startswith("/") or route.startswith("//"):
            raise ValueError("无效的接口路径")
        headers={"Accept":"application/json","Origin":self.origin,"Referer":self.origin+"/"}
        data=None
        if method != "GET":
            headers["X-CSRFToken"]=self.csrf
        if chunk is not None:
            data=chunk
            headers.update({"Content-Type":"application/octet-stream","X-Part-SHA256":digest})
        elif payload is not None:
            data=json.dumps(payload,ensure_ascii=False).encode("utf-8")
            headers["Content-Type"]="application/json"
        try:
            req=Request(self.origin+"/api/v1"+route, data=data, method=method, headers=headers)
            with self.opener.open(req,timeout=180) as response:
                if output:
                    if response.headers.get_content_type() != "application/zip":
                        raise ApiError("交付接口没有返回 ZIP 文件")
                    with output.open("wb") as target:
                        shutil.copyfileobj(response,target)
                    return
                return json.load(response)
        except HTTPError as exc:
            with exc:
                try:
                    message=json.loads(exc.read(4096)).get("error",{}).get("message")
                except (ValueError,AttributeError):
                    message=None
            raise ApiError(message or f"服务返回 HTTP {exc.code}",exc.code) from None
        except (URLError,TimeoutError,ConnectionError) as exc:
            raise ApiError("连接中断。重新选择同一文件可续传已确认的分片。") from exc

    def login(self, email, password):
        self.cookies.clear()
        self.csrf=""
        self.csrf=self.request("/bootstrap")["csrf_token"]
        session=self.request("/auth/login","POST",{"email":email,"password":password})
        self.csrf=session["csrf_token"]
        return session

    def switch(self, tenant):
        session=self.request("/tenant/switch","POST",{"tenant_id":tenant})
        self.csrf=session.get("csrf_token",self.csrf)
        return session

    def close(self):
        try:
            if self.csrf:
                self.request("/auth/logout","POST",{})
        finally:
            self.cookies.clear()
            self.csrf=""

    def upload(self, project, path, progress=lambda *_: None):
        path=Path(path)
        check_input(path)
        size=path.stat().st_size
        digest=sha_file(path)
        identity={"project_id":project,"filename":path.name,"sha256":digest,"byte_size":size}
        lookup=self.request("/upload-lookup?"+urlencode(identity))
        if lookup.get("asset_id"):
            progress(size,size)
            return lookup["asset_id"]
        session=lookup.get("session")
        if not session:
            # Stable within the UTC day; active sessions are found independently of day changes.
            day=datetime.now(timezone.utc).date().isoformat()
            key=uuid.uuid5(uuid.NAMESPACE_URL,json.dumps([day,project,path.name,digest]))
            session=self.request("/uploads","POST",{**identity,"request_key":str(key)})
        if session.get("asset_id"):
            progress(size,size)
            return session["asset_id"]
        route="/uploads/"+session["id"]
        part_size=session["part_size"]
        with path.open("rb") as source:
            index=0
            while piece:=source.read(part_size):
                if index not in session["received"]:
                    self.request(route+f"/parts/{index}","PUT",chunk=piece,digest=hashlib.sha256(piece).hexdigest())
                index+=1
                progress(source.tell(),size)
        for attempt in range(4):
            try:
                return self.request(route+"/complete","POST",{})["asset"]["id"]
            except ApiError as exc:
                if exc.status!=429 or attempt==3:
                    raise
                time.sleep(1+attempt)

    def approved(self,project):
        rows=self.request("/jobs?"+urlencode({"project_id":project,"status":"succeeded"}))["jobs"]
        return [row for row in rows if row["review_status"]=="approved" and row["output_url"]]

    def handoff(self,project,rows,directory):
        if not 1<=len(rows)<=100:
            raise ValueError("请选择 1–100 张已审片结果")
        parent=Path(directory)
        target=parent/("星绘交付-"+datetime.now().strftime("%Y%m%d-%H%M%S")+"-"+uuid.uuid4().hex[:6])
        with tempfile.TemporaryDirectory(dir=parent,prefix=".xinghui-") as working:
            stage=Path(working)/"delivery"
            stage.mkdir()
            archive=stage/"photos.zip"
            self.request("/export","POST",{"job_ids":[r["id"] for r in rows],
                         "variants":[{"format":"jpeg","edge":0}],"watermark":False},output=archive)
            entries=[]
            with zipfile.ZipFile(archive) as zipped:
                members=zipped.infolist()
                if len(members)!=len(rows):
                    raise ValueError("导出照片数量与所选项目不一致")
                for member,row in zip(members,rows):
                    if "/" in member.filename or chr(92) in member.filename or not member.filename.endswith("-"+row["id"][:8]+".jpg"):
                        raise ValueError("交付文件与所选版本不匹配")
                    with zipped.open(member) as photo:
                        digest=hashlib.file_digest(photo,"sha256").hexdigest()
                    with zipped.open(member) as photo:
                        width,height=jpeg_dimensions(photo)
                    entries.append({"job_id":row["id"],"asset_id":row["asset_id"],"member":member.filename,
                                    "width":width,"height":height,"bytes":member.file_size,
                                    "sha256":digest})
            manifest={"schema":SCHEMA,"project_id":project,"created_at":datetime.now(timezone.utc).isoformat(),
                      "archive":"photos.zip","archive_sha256":sha_file(archive),"photos":entries}
            (stage/"manifest.json").write_text(json.dumps(manifest,ensure_ascii=False,indent=2),"utf-8")
            verify_handoff(stage)
            stage.rename(target)
        return target


def verify_handoff(directory):
    root=Path(directory)
    record=json.loads((root/"manifest.json").read_text("utf-8"))
    if record.get("schema")!=SCHEMA or record.get("archive")!="photos.zip":
        raise ValueError("交付清单版本或压缩包名称不符")
    archive=root/"photos.zip"
    if sha_file(archive)!=record.get("archive_sha256"):
        raise ValueError("交付 ZIP 校验失败")
    rows=record["photos"]
    with zipfile.ZipFile(archive) as zipped:
        if not 1<=len(rows)<=100 or [r["member"] for r in rows]!=zipped.namelist():
            raise ValueError("交付文件列表不一致")
        for entry in rows:
            name=entry["member"]
            if PurePosixPath(name).name!=name or chr(92) in name or ":" in name or not name.endswith(".jpg"):
                raise ValueError("交付文件路径无效")
            if zipped.getinfo(name).file_size>512*1024**2:
                raise ValueError("单张交付照片大小超出校验范围")
            with zipped.open(name) as f:
                if jpeg_dimensions(f)!=(entry["width"],entry["height"]):
                    raise ValueError("交付照片像素尺寸校验失败")
            with zipped.open(name) as f:
                if hashlib.file_digest(f,"sha256").hexdigest()!=entry["sha256"] or zipped.getinfo(name).file_size!=entry["bytes"]:
                    raise ValueError("单张交付照片校验失败")
    return len(rows)
