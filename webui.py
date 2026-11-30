import base64
import hmac
import os
import re
from io import BytesIO
from urllib.parse import urlsplit

from flask import Flask, jsonify, render_template, request
from PIL import Image
from werkzeug.exceptions import BadRequest, HTTPException, RequestEntityTooLarge

if __package__:
    from .api_settings import MAX_SETTINGS_BYTES, SettingsStore, SettingsUnavailable
    from .images_api import APIError, Config, ImagesClient
else:
    from api_settings import MAX_SETTINGS_BYTES, SettingsStore, SettingsUnavailable
    from images_api import APIError, Config, ImagesClient


MAX_PROMPT_LENGTH = 4_000
MAX_UPLOAD_BYTES = 10 * 1024 * 1024
MAX_REQUEST_BYTES = 11 * 1024 * 1024
REQUEST_SIZE_ERROR = "请求过大。参考图不得超过 10 MB。"
MAX_UPLOAD_PIXELS = 16_000_000
IMAGE_MIME_TYPES = {"PNG": "image/png", "JPEG": "image/jpeg", "WEBP": "image/webp"}
SIZE_OPTIONS = (
    ("auto", "自动 · 由模型选择"),
    ("1024x1024", "方形 · 1024 × 1024"),
    ("1536x1024", "横向 · 1536 × 1024"),
    ("1024x1536", "纵向 · 1024 × 1536"),
)
ALLOWED_SIZES = {value for value, _ in SIZE_OPTIONS}
STORAGE_ERROR = "无法安全读取或保存生图 API 设置，请联系管理员检查设置目录和权限。"
ORIGIN_ERROR = "请从当前 Fooocus 页面提交设置。"


def _reference_image(upload):
    contents = upload.stream.read(MAX_UPLOAD_BYTES + 1)
    if len(contents) > MAX_UPLOAD_BYTES:
        raise RequestEntityTooLarge("参考图不得超过 10 MB。")
    if not contents:
        raise BadRequest("参考图为空。")

    try:
        with Image.open(BytesIO(contents), formats=list(IMAGE_MIME_TYPES)) as image:
            if image.width * image.height > MAX_UPLOAD_PIXELS:
                raise BadRequest("参考图不得超过 1600 万像素。")
            if getattr(image, "is_animated", False):
                raise BadRequest("请选择静态图片，不支持动图。")
            mime_type = IMAGE_MIME_TYPES[image.format]
            image.load()
    except Image.DecompressionBombError:
        raise BadRequest("参考图不得超过 1600 万像素。") from None
    except (EOFError, OSError, SyntaxError, ValueError):
        raise BadRequest("请选择有效的 PNG、JPEG 或 WebP 参考图。") from None

    return contents, mime_type


def _as_png(image):
    with BytesIO() as output:
        image.save(output, format="PNG")
        encoded = base64.b64encode(output.getbuffer()).decode("ascii")
    return {"data_url": f"data:image/png;base64,{encoded}"}


def _configured_origin():
    value = os.environ.get("FOOOCUS_WEB_ORIGIN", "")
    if not value:
        return None
    try:
        parts = urlsplit(value)
        if (not re.fullmatch(r"https?://[a-zA-Z0-9.\[\]:-]+", value) or not parts.hostname
                or parts.port == 0 or value != value.lower()):
            raise ValueError
    except ValueError:
        raise ValueError("FOOOCUS_WEB_ORIGIN 必须是浏览器使用的完整来源（协议、主机和可选端口），不含路径。") from None
    return value


def _settings_view(config, source, *, private):
    fields = {"model": config.model, "edits_enabled": config.edits_enabled}
    if private:
        fields.update(mode=config.mode, base_url=config.base_url, has_api_key=bool(config.api_key), source=source)
    return jsonify(fields)


def create_app(config=None):
    config = Config.from_env() if config is None else config
    store = SettingsStore(config)
    admin_token = os.environ.get("FOOOCUS_ADMIN_TOKEN", "")
    if admin_token and (not re.fullmatch(r"[!-~]{32,256}", admin_token) or admin_token == config.api_key):
        raise ValueError("FOOOCUS_ADMIN_TOKEN 必须是独立于生图 API 密钥的管理员令牌，长度为 32–256 个非空白 ASCII 字符。")
    browser_origin = _configured_origin()
    app = Flask(__name__)
    app.config.update(
        MAX_CONTENT_LENGTH=MAX_REQUEST_BYTES,
        MAX_FORM_MEMORY_SIZE=128 * 1024,
        MAX_FORM_PARTS=8,
    )

    @app.after_request
    def set_response_headers(response):
        response.headers["Content-Security-Policy"] = (
            "default-src 'none'; script-src 'self'; style-src 'self'; "
            "img-src 'self' data:; connect-src 'self'; base-uri 'none'; "
            "form-action 'self'; frame-ancestors 'none'"
        )
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["X-Content-Type-Options"] = "nosniff"
        if request.endpoint != "static":
            response.headers["Cache-Control"] = "no-store"
        return response

    @app.errorhandler(BadRequest)
    def invalid_request(error):
        message = "请求格式无效。" if error.description == BadRequest.description else error.description
        return jsonify(error=message), 400

    @app.errorhandler(RequestEntityTooLarge)
    def request_too_large(error):
        message = error.description
        if message == RequestEntityTooLarge.description:
            if request.path == "/api/settings":
                return jsonify(error="生图 API 设置内容过大。"), 413
            message = REQUEST_SIZE_ERROR
        return jsonify(error=message), 413

    @app.errorhandler(SettingsUnavailable)
    def settings_unavailable(_error):
        return jsonify(error=STORAGE_ERROR), 503

    @app.errorhandler(HTTPException)
    def http_error(error):
        messages = {404: "找不到该页面。", 405: "此地址不支持该请求方式。", 500: "Fooocus 暂时无法处理请求，请稍后重试。"}
        return jsonify(error=messages.get(error.code, "无法处理该请求。")), error.code

    @app.route("/api/settings", methods=["GET", "PUT"])
    def api_settings():
        supplied = request.headers.get("Authorization", "")
        writing = request.method == "PUT"
        private = writing or supplied.startswith("Bearer ")
        if private:
            origin = request.headers.get("Origin")
            if (request.headers.get("Sec-Fetch-Site") not in (None, "same-origin")
                    or (origin is not None and origin != (browser_origin or request.host_url.rstrip("/")))
                    or (writing and request.headers.get("X-Fooocus-Request") != "1")):
                return jsonify(error=ORIGIN_ERROR), 403
            if not admin_token:
                return jsonify(error="管理员尚未启用网页设置，请联系管理员。"), 403
            if not hmac.compare_digest(supplied.encode("utf-8"), ("Bearer " + admin_token).encode("ascii")):
                return jsonify(error="管理员令牌无效。"), 401
        if not writing:
            active, source = store.current()
            return _settings_view(active, source, private=private)

        request.max_content_length = MAX_SETTINGS_BYTES
        if request.mimetype != "application/json":
            return jsonify(error="请使用 JSON 提交生图 API 设置。"), 415
        try:
            active = store.save(request.get_json(silent=True), admin_token)
        except ValueError as error:
            return jsonify(error=str(error)), 400
        except RecursionError:
            return jsonify(error="设置内容无效，请重新填写。"), 400
        except APIError as error:
            return jsonify(error=str(error)), 400
        return _settings_view(active, "web", private=True)

    @app.get("/")
    def index():
        active, _ = store.current()
        return render_template(
            "index.html",
            edits_enabled=active.edits_enabled,
            model=active.model,
            sizes=SIZE_OPTIONS,
            max_prompt_length=MAX_PROMPT_LENGTH,
            max_upload_bytes=MAX_UPLOAD_BYTES,
        )

    @app.post("/generate")
    def generate():
        # Browsers cannot send this non-simple header cross-origin without CORS permission.
        if (request.headers.get("X-Fooocus-Request") != "1"
                or request.headers.get("Sec-Fetch-Site") not in (None, "same-origin")):
            return jsonify(error="请从当前 Fooocus 页面提交生图请求。"), 403

        if request.content_length is not None and request.content_length > MAX_REQUEST_BYTES:
            raise RequestEntityTooLarge()

        prompt = request.form.get("prompt", "").strip()
        if not prompt:
            raise BadRequest("请输入用于生成图片的提示词。")
        if len(prompt) > MAX_PROMPT_LENGTH:
            raise BadRequest(f"提示词不得超过 {MAX_PROMPT_LENGTH:,} 个字符。")

        size = request.form.get("size", "").strip() or None
        if size is not None and size not in ALLOWED_SIZES:
            raise BadRequest("请选择支持的图片尺寸。")

        active, _ = store.current()
        if admin_token and active.api_key == admin_token:
            return jsonify(error="生图 API 密钥不能与管理员令牌相同，请更新设置。"), 503
        image = None
        upload = request.files.get("image")
        if upload:
            if not active.edits_enabled:
                raise BadRequest("当前生图 API 设置未启用参考图编辑。")
            image = _reference_image(upload)

        try:
            results = ImagesClient(active).generate(prompt, size=size, image=image)
            if not results:
                return jsonify(error="生图服务未返回图片。"), 502
            images = [_as_png(result) for result in results]
        except APIError as error:
            return jsonify(error=str(error)), 502
        except Exception:
            # Do not log exception details: provider errors may include request data.
            app.logger.error("Unexpected failure while generating or encoding an image.")
            return jsonify(error="Fooocus 无法处理生成的图片，请重试。"), 500

        return jsonify(images=images)

    return app
