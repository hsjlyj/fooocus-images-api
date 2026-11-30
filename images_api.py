"""Single-request client for the OpenAI Images API and compatible providers."""

import base64
import binascii
import http.client
import ipaddress
import json
import os
import re
import socket
import ssl
import struct
import time
from contextlib import closing
from dataclasses import dataclass, field
from io import BufferedReader, BytesIO, RawIOBase
from urllib.parse import urlsplit

from PIL import Image
from urllib3.filepost import encode_multipart_formdata

_DEFAULT_BASE_URL = "https://api.openai.com/v1"
_UPLOAD_BYTES = 10 * 1024 * 1024
_RASTER_BYTES = 16 * 1024 * 1024
_B64_CHARS = 4 * ((_RASTER_BYTES + 2) // 3)
_JSON_BYTES = _B64_CHARS + 64 * 1024
_MAX_PIXELS = 16_000_000
_MAX_IMAGES = 4
_FORMATS = {"PNG": ("input.png", "image/png"), "JPEG": ("input.jpg", "image/jpeg"), "WEBP": ("input.webp", "image/webp")}
_DNS_LABEL = re.compile(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?")
_PATH = re.compile(r"(?:[A-Za-z0-9._~!$&'()*+,;=:@/-]|%[A-Fa-f0-9]{2})*")
_QUERY = re.compile(r"(?:[A-Za-z0-9._~!$&'()*+,;=:@/?-]|%[A-Fa-f0-9]{2})*")
_V6_PUBLIC = ipaddress.ip_network("2000::/3")
_SPECIAL_NETWORKS = tuple(map(ipaddress.ip_network, ("192.0.0.0/24", "192.88.99.0/24", "2001::/23", "2002::/16", "3fff::/20")))
_BAD_IMAGE = "生图服务返回了无效或不支持的图片。"
_BLOCKED_URL = "生图服务返回了不允许访问的图片地址。"
_TIMEOUT_ERROR = "生图服务响应超时，请稍后重试。"
_UNSAFE_API = "无法解析生图 API 的公网地址，或该地址不允许访问。"


class APIError(RuntimeError):
    """An Images API failure with text safe to show to the user."""


def _valid_host(host):
    if not isinstance(host, str) or not host or "%" in host:
        return False
    try:
        ipaddress.ip_address(host)
    except ValueError:
        return len(host) <= 253 and all(_DNS_LABEL.fullmatch(label) for label in host.split("."))
    return True


def _split_url(url):
    if (
        not isinstance(url, str)
        or not 0 < len(url) <= 8192
        or re.search(r"[^!-~]|[\\#]", url)
    ):
        raise ValueError("Invalid URL.")
    parts = urlsplit(url)
    if not _valid_host(parts.hostname) or not _PATH.fullmatch(parts.path) or not _QUERY.fullmatch(parts.query):
        raise ValueError("Invalid URL.")
    # Require an unambiguous authority: no userinfo, IPv6 zones or empty ports.
    authority = f"[{parts.hostname}]" if ":" in parts.hostname else parts.hostname
    port = parts.port
    if port is not None and port > 0:
        authority += f":{port}"
    if parts.netloc.lower() != authority:
        raise ValueError("Invalid URL.")
    return parts


def _base_endpoint(url):
    try:
        parts = _split_url(url)
        if parts.scheme not in {"https", "http"} or "?" in url:
            raise ValueError("Invalid API base URL.")
    except ValueError:
        raise ValueError("OPENAI_BASE_URL must be an HTTP(S) base URL without credentials, a query or a fragment.") from None
    if parts.scheme == "http":
        if parts.hostname == "localhost":
            # Do not trust DNS or /etc/hosts to keep cleartext credentials local.
            host = "127.0.0.1"
        else:
            try:
                address = ipaddress.ip_address(parts.hostname)
            except ValueError:
                address = None
            if address is None or not address.is_loopback:
                raise ValueError("OPENAI_BASE_URL may use plain HTTP only on loopback.")
            host = str(address)
    else:
        host = parts.hostname
    port = parts.port or (443 if parts.scheme == "https" else 80)
    return parts.scheme, host, port, parts.path.rstrip("/")


def normalize_public_base(url):
    """Return the canonical HTTPS root accepted from the web settings form."""
    try:
        scheme, host, port, path = _base_endpoint(url)
        if scheme != "https" or port != 443:
            raise ValueError
        if not re.fullmatch(r"(?:/[A-Za-z0-9._~-]+)*", path):
            raise ValueError
        if any(part in {".", ".."} for part in path.split("/")) or re.search(r"/images/(generations|edits)$", path):
            raise ValueError
        try:
            ip = ipaddress.ip_address(host)
        except ValueError:
            if "." not in host:
                raise ValueError from None
        else:
            family = socket.AF_INET if ip.version == 4 else socket.AF_INET6
            if not _public_address(family, (str(ip), 443, 0, 0)):
                raise ValueError
        return f"https://{f'[{host}]' if ':' in host else host}{path}"
    except ValueError:
        raise ValueError("请填写公网 HTTPS API 根地址（仅支持 443 端口），不要包含账号、参数、片段或具体生图接口。") from None


def _optional_bool(setting):
    value = os.environ.get(setting)
    if value is None:
        return None
    value = value.strip().lower()
    if value in {"1", "true", "yes", "on"}:
        return True
    if value in {"0", "false", "no", "off"}:
        return False
    raise ValueError(f"{setting} must be a boolean (true or false).")


@dataclass(frozen=True)
class Config:
    base_url: str = _DEFAULT_BASE_URL
    api_key: str = field(default="", repr=False)
    model: str = "gpt-image-1.5"
    mode: str = "openai"
    response_format: str | None = None
    result_hosts: frozenset[str] = field(default_factory=frozenset)
    timeout: float = 120.0
    edits_enabled: bool | None = None
    edit_image_field: str | None = None
    public_endpoint: bool = False
    _endpoint: tuple[str, str, int, str] = field(init=False, repr=False)

    def __post_init__(self):
        if self.public_endpoint:
            object.__setattr__(self, "base_url", normalize_public_base(self.base_url))
        endpoint = _base_endpoint(self.base_url)
        if not isinstance(self.api_key, str) or (self.api_key and not re.fullmatch(r"[!-~]{1,4096}", self.api_key)):
            raise ValueError("OPENAI_API_KEY must contain only printable non-whitespace ASCII characters.")
        if not isinstance(self.model, str) or not re.fullmatch(r"[!-~]{1,200}", self.model):
            raise ValueError("OPENAI_IMAGE_MODEL must be a non-empty model identifier.")
        if self.mode not in {"openai", "compatible"}:
            raise ValueError("FOOOCUS_IMAGES_MODE must be openai or compatible.")
        if self.mode == "openai" and (self.response_format is not None or self.edit_image_field is not None):
            raise ValueError("FOOOCUS_IMAGE_RESPONSE_FORMAT and FOOOCUS_EDIT_IMAGE_FIELD are compatible-mode settings only.")
        if self.response_format not in {None, "b64_json", "url"}:
            raise ValueError("FOOOCUS_IMAGE_RESPONSE_FORMAT must be b64_json or url.")
        if not all(_valid_host(host) for host in self.result_hosts):
            raise ValueError("FOOOCUS_RESULT_HOSTS must be a comma-separated list of exact hosts without schemes, ports or paths.")
        hosts = frozenset(host.lower() for host in self.result_hosts)
        if self.response_format == "url" and not hosts:
            raise ValueError("FOOOCUS_RESULT_HOSTS must be set when requesting URL responses.")
        if isinstance(self.timeout, bool) or not isinstance(self.timeout, (int, float)) or not 0 < self.timeout <= 600:
            raise ValueError("FOOOCUS_IMAGE_TIMEOUT must be a number of seconds greater than 0 and at most 600.")
        if self.edits_enabled is not None and not isinstance(self.edits_enabled, bool):
            raise ValueError("FOOOCUS_ENABLE_EDITS must be a boolean (true or false).")
        if self.edit_image_field is not None and not re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,62}(?:\[\])?", self.edit_image_field):
            raise ValueError("FOOOCUS_EDIT_IMAGE_FIELD must be a multipart field name, optionally ending in [].")
        object.__setattr__(self, "_endpoint", endpoint)
        object.__setattr__(self, "result_hosts", hosts)
        if self.edits_enabled is None:
            object.__setattr__(self, "edits_enabled", self.mode == "openai")
        if self.edit_image_field is None:
            object.__setattr__(self, "edit_image_field", "image[]" if self.mode == "openai" else "image")

    @classmethod
    def from_env(cls):
        """Load environment settings, failing startup with secret-free diagnostics."""
        try:
            timeout = float(os.environ.get("FOOOCUS_IMAGE_TIMEOUT", "120"))
        except ValueError:
            raise ValueError("FOOOCUS_IMAGE_TIMEOUT must be a number of seconds.") from None
        hosts = os.environ.get("FOOOCUS_RESULT_HOSTS", "").strip()
        return cls(
            base_url=os.environ.get("OPENAI_BASE_URL", _DEFAULT_BASE_URL).strip(),
            api_key=os.environ.get("OPENAI_API_KEY", "").strip(),
            model=os.environ.get("OPENAI_IMAGE_MODEL", "gpt-image-1.5").strip(),
            mode=os.environ.get("FOOOCUS_IMAGES_MODE", "openai").strip().lower(),
            response_format=os.environ.get("FOOOCUS_IMAGE_RESPONSE_FORMAT", "").strip().lower() or None,
            result_hosts=frozenset(host.strip() for host in hosts.split(",")) if hosts else frozenset(),
            timeout=timeout,
            edits_enabled=_optional_bool("FOOOCUS_ENABLE_EDITS"),
            edit_image_field=os.environ.get("FOOOCUS_EDIT_IMAGE_FIELD", "").strip() or None,
        )


def _remaining(deadline):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError
    return remaining


class _DeadlineReader(RawIOBase):
    def __init__(self, sock, deadline):
        self._sock = sock
        self._deadline = deadline
        self._stream = sock.makefile("rb", buffering=0)

    def makefile(self, mode):
        # HTTPResponse asks its socket for a buffered binary reader.
        return BufferedReader(self)

    def readable(self):
        return True

    def readinto(self, buffer):
        self._sock.settimeout(_remaining(self._deadline))
        return self._stream.readinto(buffer)

    def close(self):
        try:
            stream = getattr(self, "_stream", None)
            if stream is not None:
                stream.close()
        finally:
            super().close()


def _read_body(response, deadline, limit, error):
    lengths = response.headers.get_all("Content-Length", [])
    transfer = response.getheader("Transfer-Encoding", "").strip().lower()
    if (
        response.getheader("Content-Encoding", "identity").strip().lower() != "identity"
        or transfer not in {"", "chunked"}
        or len(lengths) > 1
        or (transfer and lengths)
    ):
        raise APIError(error)
    length = None
    if lengths:
        if not re.fullmatch(r"[0-9]{1,12}", lengths[0]) or int(lengths[0]) > limit:
            raise APIError(error)
        length = int(lengths[0])
    body = bytearray()
    while True:
        _remaining(deadline)
        chunk = response.read1(min(limit + 1 - len(body), 65536))
        if not chunk:
            break
        body.extend(chunk)
        if len(body) > limit:
            raise APIError(error)
    if length is not None and len(body) != length:
        raise APIError(error)
    return body


def _exchange(conn, method, target, headers, body, deadline, limit, error):
    # Direct HTTP connections don't consult proxy, netrc, cookie or redirect policy.
    # Apply the deadline to each receive, including headers and chunk framing.
    def response_class(sock, **kwargs):
        return http.client.HTTPResponse(_DeadlineReader(sock, deadline), **kwargs)

    conn.response_class = response_class
    with closing(conn):
        try:
            conn.connect()
            sock = conn.sock
            sock.settimeout(_remaining(deadline))
            conn.request(method, target, body=body, headers=headers)
            sock.settimeout(_remaining(deadline))
            with conn.getresponse() as response:
                if not 200 <= response.status < 300:
                    raise APIError(error)
                return _read_body(response, deadline, limit, error)
        except TimeoutError:
            raise APIError(_TIMEOUT_ERROR) from None
        except (OSError, http.client.HTTPException, ValueError):
            raise APIError(error) from None


def _public_address(family, address):
    ip = ipaddress.ip_address(address[0])
    return (
        family in {socket.AF_INET, socket.AF_INET6}
        and ip.is_global
        and not (ip.is_multicast or ip.is_reserved or ip.is_private or ip.is_loopback or ip.is_link_local)
        and (ip.version == 4 or (ip in _V6_PUBLIC and address[3] == 0))
        and not any(ip in network for network in _SPECIAL_NETWORKS)
    )


def resolve_public_address(host, error):
    try:
        addresses = socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM, proto=socket.IPPROTO_TCP)
        if addresses and all(_public_address(answer[0], answer[4]) for answer in addresses):
            return addresses[0]
    except (OSError, ValueError):
        pass
    raise APIError(error) from None


def check_public_endpoint(config):
    resolve_public_address(config._endpoint[1], _UNSAFE_API)


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    def __init__(self, host, address, *, timeout):
        super().__init__(host, 443, timeout=timeout, context=ssl.create_default_context())
        self._address = address

    def connect(self):
        family, socktype, proto, _, sockaddr = self._address
        sock = socket.socket(family, socktype, proto)
        try:
            sock.settimeout(self.timeout)
            # The numeric sockaddr came from the checked DNS answer. Keep the
            # URL hostname for the HTTP Host header, TLS SNI and verification.
            sock.connect(sockaddr)
            self.sock = self._context.wrap_socket(sock, server_hostname=self.host)
        except BaseException:
            sock.close()
            raise


def _download(url, allowed_hosts, deadline):
    if not allowed_hosts:
        raise APIError(_BLOCKED_URL)
    try:
        parts = _split_url(url)
        if parts.scheme != "https" or parts.port not in {None, 443} or parts.hostname not in allowed_hosts:
            raise ValueError("Disallowed origin.")
    except ValueError:
        raise APIError(_BLOCKED_URL) from None
    try:
        address = resolve_public_address(parts.hostname, _BLOCKED_URL)
        conn = _PinnedHTTPSConnection(parts.hostname, address, timeout=_remaining(deadline))
    except TimeoutError:
        raise APIError(_TIMEOUT_ERROR) from None
    except (OSError, ValueError):
        raise APIError("无法下载生成的图片。") from None
    target = parts.path or "/"
    if "?" in url:
        target += "?" + parts.query
    return _exchange(
        conn, "GET", target, {"Accept": "image/png, image/jpeg, image/webp"}, None,
        deadline, _RASTER_BYTES, "无法下载生成的图片。",
    )


def _open_raster(data, pixel_limit):
    # Restrict Pillow's parser selection and check geometry before image load.
    with Image.open(BytesIO(data), formats=tuple(_FORMATS)) as raster:
        width, height = raster.size
        if width <= 0 or height <= 0 or width * height > pixel_limit or getattr(raster, "n_frames", 1) != 1:
            raise ValueError("Unsupported image geometry.")
        raster.verify()
    raster = Image.open(BytesIO(data), formats=tuple(_FORMATS))
    try:
        raster.load()
    except BaseException:
        raster.close()
        raise
    return raster


_IMAGE_ERRORS = (OSError, Image.DecompressionBombError, ValueError, SyntaxError, OverflowError, EOFError, struct.error)


class ImagesClient:
    def __init__(self, config):
        self.config = config

    def generate(self, prompt, size=None, image=None):
        if not isinstance(prompt, str) or not prompt.strip():
            raise APIError("请输入用于生成图片的提示词。")
        fields = {"model": self.config.model, "prompt": prompt, "n": 1}
        if size is not None:
            if not isinstance(size, str) or not re.fullmatch(r"auto|[1-9][0-9]{0,4}x[1-9][0-9]{0,4}", size):
                raise APIError("所选的图片尺寸无效。")
            fields["size"] = size
        if self.config.response_format:
            fields["response_format"] = self.config.response_format
        if image is None:
            action = "generations"
            body = json.dumps(fields).encode("utf-8")
            content_type = "application/json"
        else:
            if not self.config.edits_enabled:
                raise APIError("未启用参考图编辑。")
            if not isinstance(image, tuple) or len(image) != 2 or not isinstance(image[0], bytes):
                raise APIError("参考图无效。")
            upload, mime = image
            if len(upload) > _UPLOAD_BYTES:
                raise APIError("参考图过大。")
            try:
                with _open_raster(upload, _MAX_PIXELS) as raster:
                    filename, content_type = _FORMATS[raster.format]
                if mime is not None and mime != content_type:
                    raise ValueError("MIME does not match the input.")
                form = [(name, str(value)) for name, value in fields.items()]
                form.append((self.config.edit_image_field, (filename, upload, content_type)))
                body, content_type = encode_multipart_formdata(form)
            except _IMAGE_ERRORS:
                raise APIError("参考图无效或格式不受支持。") from None
            action = "edits"

        scheme, host, port, path = self.config._endpoint
        if host == "api.openai.com" and not self.config.api_key:
            raise APIError("尚未配置 OpenAI API 密钥。请在「生图 API 设置」中配置，或联系管理员。")
        headers = {"Content-Type": content_type, "Accept": "application/json"}
        if self.config.api_key:
            headers["Authorization"] = "Bearer " + self.config.api_key
        error = "生图服务请求失败。请检查服务商、模型和密钥设置后重试。"
        deadline = time.monotonic() + self.config.timeout
        try:
            if self.config.public_endpoint:
                address = resolve_public_address(host, _UNSAFE_API)
                conn = _PinnedHTTPSConnection(host, address, timeout=_remaining(deadline))
            elif scheme == "https":
                conn = http.client.HTTPSConnection(host, port, timeout=self.config.timeout, context=ssl.create_default_context())
            else:
                conn = http.client.HTTPConnection(host, port, timeout=self.config.timeout)
        except TimeoutError:
            raise APIError(_TIMEOUT_ERROR) from None
        except (OSError, ValueError):
            raise APIError(error) from None
        raw = _exchange(conn, "POST", f"{path}/images/{action}", headers, body, deadline, _JSON_BYTES, error)
        return self._decode_response(raw, deadline)

    def _decode_response(self, raw, deadline):
        error = "生图服务返回了无法识别的响应。"
        try:
            payload = json.loads(raw.decode("utf-8"))
        except (ValueError, RecursionError):
            raise APIError(error) from None
        data = payload.get("data") if isinstance(payload, dict) else None
        if not isinstance(data, list) or not 1 <= len(data) <= _MAX_IMAGES:
            raise APIError(error)
        images = []
        pixels_left = _MAX_PIXELS
        try:
            for item in data:
                if not isinstance(item, dict):
                    raise APIError(error)
                encoded = item.get("b64_json")
                if encoded is not None:
                    if not isinstance(encoded, str) or not 0 < len(encoded) <= _B64_CHARS:
                        raise APIError(_BAD_IMAGE)
                    try:
                        blob = base64.b64decode(encoded, validate=True)
                    except (ValueError, binascii.Error):
                        raise APIError(_BAD_IMAGE) from None
                    if len(blob) > _RASTER_BYTES:
                        raise APIError(_BAD_IMAGE)
                elif item.get("url") is not None:
                    blob = _download(item["url"], self.config.result_hosts, deadline)
                else:
                    raise APIError(error)
                try:
                    with _open_raster(blob, pixels_left) as raster:
                        pixels_left -= raster.width * raster.height
                        mode = "RGBA" if "A" in raster.getbands() or "transparency" in raster.info else "RGB"
                        result = raster.convert(mode)
                        result.info.clear()
                        images.append(result)
                except _IMAGE_ERRORS:
                    raise APIError(_BAD_IMAGE) from None
        except APIError:
            for image in images:
                image.close()
            raise
        return images
