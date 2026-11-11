"""所有传输均为模拟；本测试文件绝不使用真实密钥或外部服务。"""
import base64
import io
import json
import socket
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from unittest.mock import Mock, patch

import requests
from PIL import Image
from requests.structures import CaseInsensitiveDict

from .provider import ImageProvider, ProviderConfig, ProviderError, atomic_write, validate_image


def png_bytes(size=(32, 48), color=(120, 80, 40)):
    stream = io.BytesIO()
    Image.new("RGB", size, color).save(stream, format="PNG")
    return stream.getvalue()


class FakeResponse:
    def __init__(self, payload=None, status=200, headers=None, body=None, chunks=None):
        self.status_code = status
        self.headers = CaseInsensitiveDict(headers or {"x-request-id": "request-test-001"})
        self.body = body if body is not None else json.dumps(payload or {}).encode("utf-8")
        self.chunks = chunks
        self.closed = False

    def iter_content(self, chunk_size=65536):
        if self.chunks is not None:
            for chunk in self.chunks:
                if isinstance(chunk, Exception):
                    raise chunk
                yield chunk
        else:
            for start in range(0, len(self.body), chunk_size):
                yield self.body[start:start + chunk_size]

    def close(self):
        self.closed = True


class FakeSession:
    def __init__(self, response=None, error=None, on_post=None):
        self.response = response
        self.error = error
        self.on_post = on_post
        self.calls = []
        self.prepared = []
        self.mounts = []
        self.trust_env = True
        self.closed = False

    def mount(self, prefix, adapter):
        self.mounts.append((prefix, adapter))

    def post(self, url, **kwargs):
        self.calls.append((url, kwargs))
        self.prepared.append(requests.Request(
            "POST", url, headers=kwargs["headers"], files=kwargs["files"], data=kwargs["data"]).prepare())
        if self.on_post:
            self.on_post()
        if self.error:
            raise self.error
        return self.response

    def close(self):
        self.closed = True


class ProviderTests(unittest.TestCase):
    def setUp(self):
        runtime = Path(__file__).resolve().parent.parent / "runtime"
        runtime.mkdir(exist_ok=True)
        self.temporary = tempfile.TemporaryDirectory(prefix="provider-tests-", dir=runtime)
        self.root = Path(self.temporary.name)
        self.source = self.root / "source.png"
        self.source.write_bytes(png_bytes())
        self.config = ProviderConfig(
            base_url="https://api.example.invalid/v1", api_key="unit-test-secret-do-not-send",
            allowed_download_hosts=("images.example.invalid",), private_root=self.root,
            max_bytes=1024 * 1024, max_pixels=100000, timeout=30,
        )

    def tearDown(self):
        self.temporary.cleanup()

    def client(self, response=None, error=None, config=None):
        session = FakeSession(response, error)
        provider = ImageProvider(config or self.config, session_factory=lambda: session)
        return provider, session

    def invoke(self, provider, **kwargs):
        return provider.edit(
            self.source, "保留人物身份和皮肤纹理，仅做轻度修饰",
            checkpoint_dir=self.root / "attempt", client_request_id="client-test-001", **kwargs)

    def test_true_multipart_model_and_single_request(self):
        response = FakeResponse({"data": [{"b64_json": base64.b64encode(png_bytes()).decode()}],
                                 "usage": {"input_tokens": 11, "output_tokens": 22}})
        provider, session = self.client(response)
        before, checkpoint = Mock(), Mock()
        result = self.invoke(provider, before_send=before, on_checkpoint=checkpoint)
        self.assertEqual(len(session.calls), 1)
        self.assertEqual(session.calls[0][0], "https://api.example.invalid/v1/images/edits")
        form = session.calls[0][1]["data"]
        self.assertEqual(form["model"], "gpt-image-2.5")
        self.assertEqual(form["n"], "1")
        self.assertNotIn("response_format", form)
        self.assertNotIn("input_fidelity", form)
        prepared = session.prepared[0]
        self.assertIn("multipart/form-data; boundary=", prepared.headers["Content-Type"])
        self.assertIn(b'name="image"; filename="input.png"', prepared.body)
        self.assertIn(self.source.read_bytes(), prepared.body)
        self.assertFalse(session.calls[0][1]["allow_redirects"])
        self.assertFalse(session.trust_env)
        self.assertEqual(session.mounts[0][1].max_retries.total, 0)
        before.assert_called_once()
        checkpoint.assert_called_once()
        self.assertEqual(result.info.width, 32)
        self.assertEqual(result.metadata["provider_request_id"], "request-test-001")
        self.assertEqual(result.metadata["usage"]["output_tokens"], 22)
        self.assertTrue(session.closed)
        self.assertTrue(response.closed)

    def test_retry_from_checkpoint_never_posts(self):
        provider, session = self.client(FakeResponse({
            "data": [{"b64_json": base64.b64encode(png_bytes()).decode()}]}))
        result = self.invoke(provider)
        again = provider.resume(self.root / "attempt")
        self.assertEqual(result.info.sha256, again.info.sha256)
        self.assertEqual(len(session.calls), 1)
        with self.assertRaises(ProviderError) as caught:
            self.invoke(provider)
        self.assertEqual(caught.exception.code, "checkpoint_exists")
        self.assertEqual(len(session.calls), 1)

    def test_read_timeout_is_unknown_and_no_retry(self):
        provider, session = self.client(error=requests.ReadTimeout(
            "upstream contained unit-test-secret-do-not-send"))
        with self.assertRaises(ProviderError) as caught:
            self.invoke(provider)
        self.assertFalse(caught.exception.definite)
        self.assertNotIn(self.config.api_key, str(caught.exception))
        self.assertEqual(len(session.calls), 1)

    def test_body_disconnect_preserves_request_id(self):
        response = FakeResponse(chunks=[b'{"data":', requests.ConnectionError("secret detail")])
        provider, session = self.client(response)
        with self.assertRaises(ProviderError) as caught:
            self.invoke(provider)
        self.assertFalse(caught.exception.definite)
        self.assertEqual(caught.exception.metadata["provider_request_id"], "request-test-001")
        self.assertEqual(len(session.calls), 1)

    def test_explicit_401_rejection_is_definite_without_raw_body(self):
        provider, session = self.client(FakeResponse(
            status=401, body=b"Authorization: unit-test-secret-do-not-send"))
        with self.assertRaises(ProviderError) as caught:
            self.invoke(provider)
        self.assertTrue(caught.exception.definite)
        self.assertNotIn("Authorization", str(caught.exception))
        self.assertNotIn(self.config.api_key, str(caught.exception))
        self.assertEqual(len(session.calls), 1)

    def test_gateway_504_and_redirect_are_unknown(self):
        for status in (302, 408, 500, 502, 504):
            with self.subTest(status=status):
                provider, session = self.client(FakeResponse(status=status))
                with self.assertRaises(ProviderError) as caught:
                    self.invoke(provider)
                self.assertFalse(caught.exception.definite)
                self.assertEqual(len(session.calls), 1)

    def test_missing_key_and_wrong_model_do_not_send(self):
        for config in (replace(self.config, api_key=""), replace(self.config, model="gpt-image-2.5-flare")):
            provider, session = self.client(config=config)
            before = Mock()
            with self.assertRaises(ProviderError) as caught:
                self.invoke(provider, before_send=before)
            self.assertTrue(caught.exception.definite)
            self.assertEqual(session.calls, [])
            before.assert_not_called()
        self.assertNotIn(self.config.api_key, repr(self.config))

    def test_input_bytes_and_pixels_checked_before_dispatch(self):
        for cap in ({"max_bytes": 5}, {"max_pixels": 10}):
            provider, session = self.client(config=replace(self.config, **cap))
            before = Mock()
            with self.assertRaises(ProviderError) as caught:
                self.invoke(provider, before_send=before)
            self.assertEqual(caught.exception.code, "invalid_input_image")
            before.assert_not_called()
            self.assertEqual(session.calls, [])

    def test_fake_extension_and_truncated_image_are_rejected(self):
        self.source.write_bytes(b"<html>not an image</html>")
        with self.assertRaises(ProviderError):
            validate_image(self.source, self.config, input_image=True)
        self.source.write_bytes(png_bytes()[:40])
        with self.assertRaises(ProviderError):
            validate_image(self.source, self.config, input_image=True)

    def test_file_outside_private_root_rejected_before_post(self):
        provider, session = self.client()
        with self.assertRaises(ProviderError) as caught:
            provider.edit(self.root.parent / "outside.png", "test", checkpoint_dir=self.root / "attempt",
                          client_request_id="request")
        self.assertEqual(caught.exception.code, "unsafe_storage_path")
        self.assertEqual(session.calls, [])

    def test_invalid_base64_and_invalid_output_are_unknown(self):
        for encoded in ("not base64!!!", base64.b64encode(b"not a photo").decode()):
            with self.subTest(encoded=encoded):
                provider, session = self.client(FakeResponse({"data": [{"b64_json": encoded}]}))
                with self.assertRaises(ProviderError) as caught:
                    self.invoke(provider)
                self.assertFalse(caught.exception.definite)
                self.assertEqual(len(session.calls), 1)
                checkpoint = self.root / "attempt" / "checkpoint.json"
                if checkpoint.exists():
                    checkpoint.unlink()

    def test_base64_preferred_without_url_download(self):
        provider, session = self.client(FakeResponse({"data": [{
            "b64_json": base64.b64encode(png_bytes()).decode(), "url": "http://127.0.0.1/private"}]}))
        with patch.object(provider, "_download", side_effect=AssertionError("must not download")):
            result = self.invoke(provider)
        self.assertTrue(result.path.is_file())
        self.assertEqual(len(session.calls), 1)

    def test_url_allowlist_private_addresses_and_host_boundary(self):
        provider, _ = self.client()
        urls = [
            "http://images.example.invalid/a.png", "https://127.0.0.1/a.png",
            "https://images.example.invalid.evil.test/a.png",
            "https://images.example.invalid:8443/a.png",
            "https://user:pass@images.example.invalid/a.png",
        ]
        for url in urls:
            with self.subTest(url=url):
                with self.assertRaises(ProviderError):
                    provider._download_target(url)
        for addresses in (["127.0.0.1"], ["10.0.0.2"], ["::1"], ["169.254.169.254"],
                          ["93.184.216.34", "192.168.0.1"]):
            answers = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, 443)) for ip in addresses]
            with patch("studio.provider.socket.getaddrinfo", return_value=answers):
                with self.assertRaises(ProviderError):
                    provider._download_target("https://images.example.invalid/a.png")

    def test_pinned_https_download_keeps_sni_and_never_sends_key(self):
        provider, _ = self.client()
        binary = png_bytes()
        response = Mock(status=200, headers={"Content-Length": str(len(binary))})
        response.stream.return_value = iter([binary])
        pool = Mock()
        pool.urlopen.return_value = response
        answers = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))]
        with patch("studio.provider.socket.getaddrinfo", return_value=answers), \
                patch("studio.provider.urllib3.HTTPSConnectionPool", return_value=pool) as factory:
            self.assertEqual(provider._download("https://images.example.invalid/a.png?sig=private"), binary)
        self.assertEqual(factory.call_args.args[0], "93.184.216.34")
        self.assertEqual(factory.call_args.kwargs["server_hostname"], "images.example.invalid")
        self.assertEqual(factory.call_args.kwargs["assert_hostname"], "images.example.invalid")
        args = pool.urlopen.call_args
        self.assertEqual(args.args[0], "GET")
        self.assertNotIn("Authorization", args.kwargs["headers"])
        self.assertFalse(args.kwargs["redirect"])
        self.assertFalse(args.kwargs["retries"])
        pool.close.assert_called_once()

    def test_download_redirect_and_oversize_are_rejected(self):
        provider, _ = self.client()
        for status, headers, chunks in [
            (302, {}, []), (200, {"Content-Length": str(self.config.max_bytes + 1)}, []),
            (200, {}, [b"x" * (self.config.max_bytes + 1)]),
        ]:
            response = Mock(status=status, headers=headers)
            response.stream.return_value = iter(chunks)
            pool = Mock()
            pool.urlopen.return_value = response
            with patch.object(provider, "_download_target", return_value=("images.example.invalid", "93.184.216.34", "/a")), \
                    patch("studio.provider.urllib3.HTTPSConnectionPool", return_value=pool):
                with self.assertRaises(ProviderError):
                    provider._download("unused")

    def test_url_checkpoint_survives_download_failure_and_resumes_without_post(self):
        provider, session = self.client(FakeResponse({"data": [{
            "url": "https://images.example.invalid/photo.png?sig=private"}]}))
        with patch.object(provider, "_download", side_effect=ProviderError("download_unavailable", "暂不可用")):
            with self.assertRaises(ProviderError):
                self.invoke(provider)
        self.assertTrue((self.root / "attempt" / "checkpoint.json").exists())
        with patch.object(provider, "_download", return_value=png_bytes()):
            result = provider.resume(self.root / "attempt")
        self.assertEqual(result.info.width, 32)
        self.assertEqual(len(session.calls), 1)

    def test_usage_and_cost_do_not_guess_units_or_store_secrets(self):
        payload = {"data": [{"b64_json": base64.b64encode(png_bytes()).decode()}],
                   "usage": {"input_tokens": 10, "authorization": self.config.api_key,
                             "output_tokens_details": {"image_tokens": 20}},
                   "cost_currency": "USD", "actual_cost_cents": "0.5"}
        provider, _ = self.client(FakeResponse(payload, headers={"x-request-id": self.config.api_key}))
        result = self.invoke(provider)
        self.assertEqual(result.metadata["provider_request_id"], "")
        self.assertIsNone(result.metadata["actual_cost_cents"])
        self.assertNotIn("authorization", result.metadata["usage"])
        self.assertNotIn(self.config.api_key, result.checkpoint_path.read_text(encoding="utf-8"))

    def test_explicit_cny_cost_is_preserved(self):
        provider, _ = self.client(FakeResponse({
            "data": [{"b64_json": base64.b64encode(png_bytes()).decode()}],
            "cost_currency": "CNY", "actual_cost_cents": "12.3456"}))
        self.assertEqual(self.invoke(provider).metadata["actual_cost_cents"], "12.3456")

    def test_image_committed_before_manifest_crash_can_be_recovered(self):
        provider, session = self.client(FakeResponse({
            "data": [{"b64_json": base64.b64encode(png_bytes()).decode()}]}))
        def fail_manifest(path, data):
            if path.name == "checkpoint.json":
                raise OSError("simulated crash before manifest")
            atomic_write(path, data)
        with patch("studio.provider.atomic_write", side_effect=fail_manifest):
            with self.assertRaises(ProviderError):
                self.invoke(provider)
        self.assertTrue((self.root / "attempt" / "response-image.bin").exists())
        self.assertFalse((self.root / "attempt" / "checkpoint.json").exists())
        result = provider.resume(self.root / "attempt")
        self.assertEqual(result.info.width, 32)
        self.assertTrue(result.checkpoint_path.exists())
        self.assertEqual(len(session.calls), 1)

