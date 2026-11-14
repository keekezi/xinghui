"""一次图像编辑调用与私有结果恢复。

依据 OpenAI Images 编辑协议自行实现；第三方型号固定 gpt-image-2.5。
POST 永不自动重试。错误只返回受控中文，不保存上游原始错误正文。
"""
from __future__ import annotations

import base64
import binascii
import hashlib
import ipaddress
import json
import math
import os
import re
import socket
import tempfile
import time
import warnings
from dataclasses import dataclass, field
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Callable
from urllib.parse import urlsplit

import certifi
import requests
import urllib3
from django.conf import settings
from PIL import Image


MODEL = "gpt-image-2.5"
FORMATS = {"PNG": ("png", "image/png"), "JPEG": ("jpg", "image/jpeg"),
           "WEBP": ("webp", "image/webp")}
SAFE_ID = re.compile(r"^[A-Za-z0-9_.:/-]{1,200}$")
MAX_MANIFEST_BYTES = 64 * 1024


@dataclass(frozen=True)
class ProviderConfig:
    base_url: str
    api_key: str = field(repr=False)
    model: str = MODEL
    allowed_download_hosts: tuple[str, ...] = ()
    timeout: int = 240
    max_bytes: int = 50 * 1024 * 1024
    max_pixels: int = 60 * 1024 * 1024
    private_root: Path = Path(".")

    @classmethod
    def from_settings(cls):
        return cls(
            base_url=settings.IMAGE_API_BASE_URL,
            api_key=settings.IMAGE_API_KEY,
            model=settings.IMAGE_MODEL,
            allowed_download_hosts=tuple(settings.IMAGE_ALLOWED_DOWNLOAD_HOSTS),
            timeout=int(settings.IMAGE_REQUEST_TIMEOUT),
            max_bytes=int(settings.IMAGE_MAX_BYTES),
            max_pixels=int(settings.IMAGE_MAX_PIXELS),
            private_root=Path(settings.PRIVATE_STORAGE_ROOT).resolve(),
        )


@dataclass(frozen=True)
class ImageInfo:
    width: int
    height: int
    format: str
    byte_size: int
    sha256: str

    @property
    def extension(self):
        return FORMATS[self.format][0]


@dataclass(frozen=True)
class ImageResult:
    path: Path
    info: ImageInfo
    metadata: dict
    checkpoint_path: Path


class ProviderError(Exception):
    """definite=True 只表示本次没有可交付结果，不意味着供应商费用为零。"""

    def __init__(self, code, message, *, definite=False, metadata=None):
        super().__init__(message)
        self.code = code
        self.safe_message = message
        self.definite = definite
        self.metadata = metadata or {}


def private_path(path: str | Path, root: Path | None = None) -> Path:
    root = Path(root or settings.PRIVATE_STORAGE_ROOT).resolve()
    candidate = Path(path)
    candidate = (candidate if candidate.is_absolute() else root / candidate).resolve()
    if not candidate.is_relative_to(root) or candidate == root:
        raise ProviderError("unsafe_storage_path", "图片存储位置无效", definite=True)
    return candidate


def atomic_write(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=".writing-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def validate_image(path: Path, config: ProviderConfig, *, input_image=False) -> ImageInfo:
    """检查真实字节、帧数、像素与完整解码，防止只信任文件后缀。"""
    try:
        count = path.stat().st_size
        if count <= 0 or count > config.max_bytes:
            raise ValueError("size")
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(path) as picture:
                fmt = picture.format
                width, height = picture.size
                if (fmt not in FORMATS or getattr(picture, "n_frames", 1) != 1
                        or width <= 0 or height <= 0
                        or width * height > config.max_pixels):
                    raise ValueError("image")
                picture.verify()
            with Image.open(path) as picture:
                picture.load()
        digest = hashlib.sha256()
        with path.open("rb") as handle:
            for block in iter(lambda: handle.read(65536), b""):
                digest.update(block)
        return ImageInfo(width, height, fmt, count, digest.hexdigest())
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError,
            Image.DecompressionBombWarning):
        raise ProviderError(
            "invalid_input_image" if input_image else "invalid_output_image",
            "输入图片格式、大小或像素不符合要求" if input_image else "模型结果不是完整有效图片，等待核对",
            definite=input_image,
        ) from None


def _safe_request_id(value, secret=""):
    if not isinstance(value, str) or (secret and secret in value):
        return ""
    return value if SAFE_ID.fullmatch(value) else ""


def _clean_usage(value, depth=0):
    if not isinstance(value, dict) or depth > 2:
        return {}
    allowed = {
        "input_tokens", "output_tokens", "total_tokens", "prompt_tokens",
        "completion_tokens", "input_tokens_details", "output_tokens_details",
        "prompt_tokens_details", "completion_tokens_details", "text_tokens",
        "image_tokens", "cached_tokens", "reasoning_tokens",
    }
    clean = {}
    for key, item in value.items():
        if key not in allowed:
            continue
        if type(item) is int and 0 <= item <= 10**12:
            clean[key] = item
        elif isinstance(item, dict):
            clean[key] = _clean_usage(item, depth + 1)
    return clean


def _cost_cents(payload):
    # 仅接受明确标记人民币和分的字段；不猜 quota、USD 或无单位 cost。
    if str(payload.get("cost_currency", "")).upper() not in {"CNY", "RMB"}:
        return None
    value = payload.get("actual_cost_cents")
    if value is None or isinstance(value, bool):
        return None
    try:
        amount = Decimal(str(value))
        if not amount.is_finite() or amount < 0 or amount > Decimal("9999999999"):
            return None
        return str(amount.quantize(Decimal("0.0001")))
    except (InvalidOperation, ValueError):
        return None


def _metadata(response, payload, elapsed_ms, config):
    request_id = ""
    for header in ("x-request-id", "request-id", "x-oneapi-request-id", "x-new-api-request-id"):
        request_id = _safe_request_id(response.headers.get(header), config.api_key)
        if request_id:
            break
    if not request_id:
        request_id = _safe_request_id(payload.get("request_id"), config.api_key)
    return {
        "provider_request_id": request_id,
        "http_status": int(response.status_code),
        "elapsed_ms": int(elapsed_ms),
        "usage": _clean_usage(payload.get("usage")),
        "actual_cost_cents": _cost_cents(payload),
    }


def _request_options(size, quality):
    if size != "auto":
        matched = re.fullmatch(r"([1-9]\d{2,3})x([1-9]\d{2,3})", str(size))
        if not matched:
            raise ProviderError("invalid_image_size", "模型输出尺寸配置无效", definite=True)
        width, height = map(int, matched.groups())
        if (width % 16 or height % 16 or max(width, height) > 3840
                or width * height > 8294400 or max(width, height) > min(width, height) * 3):
            raise ProviderError("invalid_image_size", "模型输出尺寸配置无效", definite=True)
    if quality not in {"auto", "low", "medium", "high", "xhigh", "max"}:
        raise ProviderError("invalid_image_quality", "模型画质配置无效", definite=True)
    return {"model": MODEL, "prompt": "", "n": "1", "size": str(size), "quality": quality}


class ImageProvider:
    def __init__(self, config=None, *, session_factory=None):
        self.config = config or ProviderConfig.from_settings()
        self.session_factory = session_factory or requests.Session

    def _endpoint(self):
        parsed = urlsplit(self.config.base_url)
        if (parsed.scheme != "https" or not parsed.hostname or parsed.username
                or parsed.password or parsed.query or parsed.fragment):
            raise ProviderError("invalid_provider_url", "图像服务地址配置无效", definite=True)
        if self.config.model != MODEL:
            raise ProviderError("invalid_provider_model", "本阶段图像型号必须为 gpt-image-2.5", definite=True)
        if not self.config.api_key:
            raise ProviderError("provider_key_missing", "管理员尚未配置图像服务密钥", definite=True)
        if self.config.timeout < 1 or self.config.timeout > 1800:
            raise ProviderError("invalid_provider_timeout", "图像服务超时配置无效", definite=True)
        return self.config.base_url.rstrip("/") + "/images/edits"

    def edit(self, input_path, prompt, *, checkpoint_dir, client_request_id,
             size="1024x1536", quality="high", before_send: Callable | None = None,
             on_checkpoint: Callable | None = None):
        """只发一次 POST。before_send 必须先提交派发记录，才会进入网络操作。"""
        config = self.config
        endpoint = self._endpoint()
        source = private_path(input_path, config.private_root)
        info = validate_image(source, config, input_image=True)
        directory = private_path(checkpoint_dir, config.private_root)
        manifest_path = directory / "checkpoint.json"
        if manifest_path.exists():
            raise ProviderError("checkpoint_exists", "已存在模型结果，请恢复原结果")
        if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 32000:
            raise ProviderError("invalid_prompt", "修图要求为空或超过长度上限", definite=True)
        if not _safe_request_id(client_request_id):
            raise ProviderError("invalid_client_request_id", "任务标识无效", definite=True)
        fields = _request_options(size, quality)
        fields["prompt"] = prompt
        directory.mkdir(parents=True, exist_ok=True)
        start = time.monotonic()
        metadata = {}
        session = self.session_factory()
        response = None
        try:
            session.trust_env = False  # 不读取 netrc，也不继承机器代理凭据。
            session.mount("https://", requests.adapters.HTTPAdapter(max_retries=0))
            with source.open("rb") as handle:
                if before_send:
                    before_send()
                response = session.post(
                    endpoint,
                    headers={"Authorization": "Bearer " + config.api_key,
                             "X-Client-Request-Id": client_request_id,
                             "Accept": "application/json",
                             "Accept-Encoding": "identity"},
                    data=fields,
                    files={"image": ("input." + info.extension, handle, FORMATS[info.format][1])},
                    timeout=(min(15, config.timeout), config.timeout),
                    allow_redirects=False,
                    stream=True,
                )
                metadata = _metadata(response, {}, (time.monotonic() - start) * 1000, config)
                if response.status_code != 200:
                    definite = response.status_code in {400, 401, 402, 403, 404, 405, 413, 415, 422, 429}
                    raise ProviderError(
                        "provider_rejected" if definite else "provider_status_unknown",
                        "图像服务拒绝本次请求，请检查配置或额度" if definite else "图像服务响应未能确认结果，暂不重复提交",
                        definite=definite, metadata=metadata,
                    )
                maximum = math.ceil(config.max_bytes / 3) * 4 + 1024 * 1024
                chunks, length = [], 0
                for chunk in response.iter_content(chunk_size=65536):
                    if time.monotonic() - start > config.timeout:
                        raise ProviderError("provider_timeout", "模型请求超时，结果待确认", metadata=metadata)
                    length += len(chunk)
                    if length > maximum:
                        raise ProviderError("response_too_large", "图像服务响应超过安全上限", metadata=metadata)
                    chunks.append(chunk)
                try:
                    payload = json.loads(b"".join(chunks))
                except (ValueError, UnicodeDecodeError):
                    raise ProviderError("invalid_provider_response", "模型返回格式无法识别，结果待确认", metadata=metadata) from None
                if not isinstance(payload, dict):
                    raise ProviderError("invalid_provider_response", "模型返回格式无法识别，结果待确认", metadata=metadata)
                metadata = _metadata(response, payload, (time.monotonic() - start) * 1000, config)
                data = payload.get("data")
                if not isinstance(data, list) or len(data) != 1 or not isinstance(data[0], dict):
                    raise ProviderError("missing_image_result", "模型未返回唯一有效图片，结果待确认", metadata=metadata)
                item = data[0]
                manifest = {"version": 1, "client_request_id": client_request_id,
                            "metadata": metadata, "input_sha256": info.sha256}
                encoded = item.get("b64_json")
                if isinstance(encoded, str) and encoded:
                    if len(encoded) > math.ceil(config.max_bytes / 3) * 4 + 4:
                        raise ProviderError("image_too_large", "模型图片超过安全大小上限", metadata=metadata)
                    try:
                        binary = base64.b64decode(encoded, validate=True)
                    except (ValueError, binascii.Error):
                        raise ProviderError("invalid_base64", "模型图片编码无效，结果待确认", metadata=metadata) from None
                    if not binary or len(binary) > config.max_bytes:
                        raise ProviderError("image_too_large", "模型图片超过安全大小上限", metadata=metadata)
                    atomic_write(directory / "response-image.bin", binary)
                    manifest["image_file"] = "response-image.bin"
                    # Persist receipt time as soon as image bytes are durable;
                    # a crash while writing the manifest must not erase proof
                    # that the paid result arrived before its original cutoff.
                    if on_checkpoint:
                        on_checkpoint(metadata)
                elif isinstance(item.get("url"), str) and 0 < len(item["url"]) <= 8192:
                    manifest["result_url"] = item["url"]
                else:
                    raise ProviderError("missing_image_result", "模型未返回可恢复图片，结果待确认", metadata=metadata)
                atomic_write(manifest_path, json.dumps(manifest, ensure_ascii=False).encode("utf-8"))
                if on_checkpoint and "image_file" not in manifest:
                    on_checkpoint(metadata)
            return self.resume(directory)
        except ProviderError as exc:
            if not exc.metadata:
                exc.metadata = metadata
            raise
        except requests.RequestException:
            raise ProviderError("provider_network_unknown", "模型请求连接中断，结果待确认", metadata=metadata) from None
        except OSError:
            raise ProviderError("provider_storage_unknown", "结果保存中断，正在等待恢复", metadata=metadata) from None
        finally:
            if response is not None:
                response.close()
            session.close()

    def resume(self, checkpoint_dir):
        """只恢复同一响应的下载/校验，绝不调用编辑接口。"""
        directory = private_path(checkpoint_dir, self.config.private_root)
        manifest_path = directory / "checkpoint.json"
        metadata = {}
        try:
            if not manifest_path.is_file():
                # 原子图像落盘后、manifest写入前进程退出，仍可恢复同一已付费结果。
                raw_path = directory / "response-image.bin"
                if raw_path.is_file():
                    info = validate_image(raw_path, self.config)
                    atomic_write(manifest_path, json.dumps({
                        "version": 1, "image_file": "response-image.bin", "metadata": {},
                    }).encode("utf-8"))
                    return ImageResult(raw_path, info, {}, manifest_path)
                raise ProviderError("checkpoint_unavailable", "尚无可恢复结果")
            if manifest_path.stat().st_size > MAX_MANIFEST_BYTES:
                raise ProviderError("checkpoint_unavailable", "尚无可恢复结果")
            manifest = json.loads(manifest_path.read_bytes())
            if not isinstance(manifest, dict) or manifest.get("version") != 1:
                raise ValueError("manifest")
            meta = manifest.get("metadata", {})
            if not isinstance(meta, dict):
                raise ValueError("metadata")
            metadata = {
                "provider_request_id": _safe_request_id(meta.get("provider_request_id"), self.config.api_key),
                "http_status": meta.get("http_status") if type(meta.get("http_status")) is int else None,
                "elapsed_ms": meta.get("elapsed_ms") if type(meta.get("elapsed_ms")) is int else 0,
                "usage": _clean_usage(meta.get("usage")),
                "actual_cost_cents": meta.get("actual_cost_cents"),
            }
            file_name = manifest.get("image_file")
            if file_name:
                if file_name != "response-image.bin":
                    raise ValueError("path")
                image_path = private_path(directory / file_name, self.config.private_root)
            elif isinstance(manifest.get("result_url"), str):
                binary = self._download(manifest["result_url"])
                image_path = directory / "response-image.bin"
                atomic_write(image_path, binary)
                manifest["image_file"] = "response-image.bin"
                atomic_write(manifest_path, json.dumps(manifest, ensure_ascii=False).encode("utf-8"))
            else:
                raise ValueError("source")
            info = validate_image(image_path, self.config)
            return ImageResult(image_path, info, metadata, manifest_path)
        except ProviderError as exc:
            if not exc.metadata:
                exc.metadata = metadata
            raise
        except (OSError, ValueError, TypeError, UnicodeDecodeError):
            raise ProviderError("checkpoint_unavailable", "结果恢复尚未完成，请稍后核对", metadata=metadata) from None

    def _download_target(self, url):
        try:
            parsed = urlsplit(url)
            host = (parsed.hostname or "").encode("idna").decode("ascii").lower()
            if (parsed.scheme != "https" or parsed.username or parsed.password or parsed.fragment
                    or parsed.port not in (None, 443) or not host
                    or host.endswith(".") or any(ord(char) < 33 for char in url)):
                raise ValueError("url")
            allowed = {str(item).lower() for item in self.config.allowed_download_hosts}
            if host not in allowed:
                raise ValueError("host")
            addresses = {item[4][0] for item in socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)}
            if not addresses or any(not ipaddress.ip_address(ip).is_global for ip in addresses):
                raise ValueError("ip")
            address = sorted(addresses)[0]
            target = parsed.path or "/"
            if parsed.query:
                target += "?" + parsed.query
            return host, address, target
        except (ValueError, UnicodeError, OSError):
            raise ProviderError("unsafe_result_url", "结果下载地址未通过安全校验，请由管理员核对可信域名") from None

    def _download(self, url):
        host, address, target = self._download_target(url)
        # IP 固定与原主机的 SNI/证书校验同时保留，阻断 DNS 重绑定。
        pool = urllib3.HTTPSConnectionPool(
            address, port=443, server_hostname=host, assert_hostname=host,
            cert_reqs="CERT_REQUIRED", ca_certs=certifi.where(),
            timeout=urllib3.Timeout(connect=10, read=30), retries=False,
        )
        response = None
        try:
            response = pool.urlopen(
                "GET", target, headers={"Host": host, "Accept": "image/*", "Accept-Encoding": "identity"},
                redirect=False, assert_same_host=False, preload_content=False, retries=False,
            )
            if response.status != 200:
                raise ProviderError("download_unavailable", "已有图片暂时无法下载，将恢复同一结果")
            raw_length = response.headers.get("Content-Length")
            if raw_length and (not raw_length.isdecimal() or int(raw_length) > self.config.max_bytes):
                raise ProviderError("download_too_large", "结果文件超过安全大小上限")
            start, total, chunks = time.monotonic(), 0, []
            for block in response.stream(65536, decode_content=True):
                total += len(block)
                if total > self.config.max_bytes:
                    raise ProviderError("download_too_large", "结果文件超过安全大小上限")
                if time.monotonic() - start > min(self.config.timeout, 120):
                    raise ProviderError("download_timeout", "已有图片下载超时，将恢复同一结果")
                chunks.append(block)
            return b"".join(chunks)
        except ProviderError:
            raise
        except (urllib3.exceptions.HTTPError, OSError, ValueError):
            raise ProviderError("download_unavailable", "已有图片下载中断，将恢复同一结果") from None
        finally:
            if response is not None:
                response.close()
            pool.close()

