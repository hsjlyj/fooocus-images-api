import json
import os
import re
import secrets
import stat
from contextlib import contextmanager
from pathlib import Path

try:
    import fcntl
except ImportError:  # Environment-only operation remains available on Windows.
    fcntl = None

if __package__:
    from .images_api import Config, check_public_endpoint, normalize_public_base
else:
    from images_api import Config, check_public_endpoint, normalize_public_base


_SETTINGS_NAME = "settings.json"
_FIELDS = {"mode", "base_url", "model", "api_key", "edits_enabled"}
MAX_SETTINGS_BYTES = 16 * 1024
_ROOT = Path(__file__).resolve().parent
_DEFAULT_DIR = _ROOT / ".fooocus-state"


class SettingsUnavailable(RuntimeError):
    """The private settings storage cannot be safely used."""


class SettingsStore:
    def __init__(self, defaults):
        self.defaults = defaults
        self.directory = Path(os.environ.get("FOOOCUS_STATE_DIR") or _DEFAULT_DIR)
        if not self.directory.is_absolute() or (
            self.directory != _DEFAULT_DIR and self.directory.resolve().is_relative_to(_ROOT)
        ):
            raise ValueError("FOOOCUS_STATE_DIR 必须是项目目录之外的绝对路径，或使用默认路径。")

    @contextmanager
    def _open_directory(self, *, write=False):
        if fcntl is None:
            if write or os.path.lexists(self.directory):
                raise SettingsUnavailable
            yield None
            return
        if write:
            self.directory.mkdir(mode=0o700, exist_ok=True)
        try:
            fd = os.open(self.directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        except FileNotFoundError:
            if write:
                raise
            yield None
            return
        try:
            info = os.fstat(fd)
            if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700:
                raise SettingsUnavailable
            if write:
                fcntl.flock(fd, fcntl.LOCK_EX)
            yield fd
        finally:
            os.close(fd)

    def _read(self, directory):
        if directory is None:
            return None
        try:
            fd = os.open(_SETTINGS_NAME, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        except FileNotFoundError:
            return None
        with os.fdopen(fd, "rb") as file:
            info = os.fstat(file.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid()
                    or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink > 1):
                raise SettingsUnavailable
            raw = file.read(MAX_SETTINGS_BYTES + 1)
        if len(raw) > MAX_SETTINGS_BYTES:
            raise SettingsUnavailable
        try:
            config = self._parse(json.loads(raw))
            if config.mode == "openai" and not config.api_key:
                raise ValueError
            return config
        except (ValueError, RecursionError):
            raise SettingsUnavailable from None

    def current(self):
        try:
            with self._open_directory() as directory:
                config = self._read(directory)
        except OSError:
            raise SettingsUnavailable from None
        return (config, "web") if config else (self.defaults, "env")

    def _parse(self, data):
        if (not isinstance(data, dict) or set(data) != _FIELDS
                or not all(isinstance(data[field], str) for field in _FIELDS - {"edits_enabled"})
                or type(data["edits_enabled"]) is not bool):
            raise ValueError("设置内容无效，请重新填写。")
        if data["mode"] not in {"openai", "compatible"}:
            raise ValueError("请选择 OpenAI 或兼容模式。")
        model = data["model"].strip()
        if not re.fullmatch(r"[!-~]{1,200}", model):
            raise ValueError("请填写有效的模型标识（1–200 个非空白 ASCII 字符）。")
        if data["api_key"] and not re.fullmatch(r"[!-~]{1,4096}", data["api_key"]):
            raise ValueError("API 密钥只能包含非空白 ASCII 字符，最多 4096 个字符。")
        return Config(
            mode=data["mode"], base_url=data["base_url"].strip(), model=model,
            api_key=data["api_key"], edits_enabled=data["edits_enabled"], public_endpoint=True,
            timeout=self.defaults.timeout, result_hosts=self.defaults.result_hosts,
        )

    def save(self, data, admin_token):
        candidate = self._parse(data)
        if candidate.api_key == admin_token:
            raise ValueError("生图 API 密钥不能与管理员令牌相同。")
        try:
            with self._open_directory(write=True) as directory:
                saved = self._read(directory)
                previous = saved or self.defaults
                same_target = previous.mode == candidate.mode and previous._endpoint == candidate._endpoint
                values = {field: getattr(candidate, field) for field in _FIELDS}
                if not candidate.api_key:
                    if previous.api_key and not same_target:
                        raise ValueError("切换 API 根地址或模式时，请填写新服务商的 API 密钥。")
                    if saved is not None and same_target:
                        values["api_key"] = saved.api_key
                if not values["api_key"] and (candidate.mode == "openai" or candidate._endpoint[1] == "api.openai.com"):
                    raise ValueError("请填写 OpenAI API 密钥；网页设置不会沿用环境变量中的密钥。")
                if values["api_key"]:
                    for existing in (previous, self.defaults):
                        if (values["api_key"] == existing.api_key
                                and (existing.mode, existing._endpoint) != (candidate.mode, candidate._endpoint)):
                            raise ValueError("不能将现有密钥用于不同的 API 根地址或模式，请填写新密钥。")
                if values["api_key"] == admin_token:
                    raise ValueError("生图 API 密钥不能与管理员令牌相同。")
                check_public_endpoint(candidate)
                self._atomic_write(directory, values)
        except OSError:
            raise SettingsUnavailable from None
        return self._parse(values)

    @staticmethod
    def _atomic_write(directory, values):
        name = ".settings-" + secrets.token_hex(12)
        fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=directory)
        try:
            with os.fdopen(fd, "w", encoding="ascii") as file:
                os.fchmod(file.fileno(), 0o600)
                json.dump(values, file)
                file.flush()
                os.fsync(file.fileno())
            os.replace(name, _SETTINGS_NAME, src_dir_fd=directory, dst_dir_fd=directory)
            os.fsync(directory)
        finally:
            try:
                os.unlink(name, dir_fd=directory)
            except FileNotFoundError:
                pass
