import base64
import json
import os
from pathlib import Path
import socket
import stat
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import ANY, MagicMock, patch

from images_api import Config, _PinnedHTTPSConnection
from tests.mock_images import MockResponse, png_fixture
from tests.test_images_e2e import download_response
from webui import create_app


ADMIN = "test-only-admin-token-never-production"
ENV_KEY = "test-environment-key"
WEB_KEY = "test-web-provider-key"
ORIGIN = "https://studio.example.test"
PROVIDER = "https://provider.example.test/v1"
HEADERS = {"Authorization": "Bearer " + ADMIN, "Origin": ORIGIN,
           "X-Fooocus-Request": "1", "Sec-Fetch-Site": "same-origin"}
PUBLIC_ANSWER = (socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", ("93.184.216.34", 443))
PRIVATE_ANSWER = (*PUBLIC_ANSWER[:4], ("169.254.169.254", 443))


@unittest.skipUnless(os.name == "posix", "Web settings use private POSIX storage")
class WebSettingsTests(unittest.TestCase):
    def setUp(self):
        self.directory = Path(self.enterContext(TemporaryDirectory())) / "state"
        self.env = self.enterContext(patch.dict(os.environ, {
            "FOOOCUS_STATE_DIR": str(self.directory), "FOOOCUS_ADMIN_TOKEN": ADMIN,
            "FOOOCUS_WEB_ORIGIN": ORIGIN,
        }, clear=True))
        self.resolve = self.enterContext(patch("images_api.socket.getaddrinfo", return_value=[PUBLIC_ANSWER]))
        self.connect = self.enterContext(patch("images_api._PinnedHTTPSConnection"))
        self.browser = self.new_browser()
        self.settings = dict(base_url=PROVIDER, mode="compatible", model="mock-model",
                             api_key=WEB_KEY, edits_enabled=True)

    def new_browser(self, defaults=None):
        return create_app(defaults or Config(api_key=ENV_KEY)).test_client()

    def save(self, headers=HEADERS, **fields):
        return self.browser.put("/api/settings", headers=headers, json={**self.settings, **fields})

    def assert_error(self, response, status, text=None):
        self.assertEqual(response.status_code, status)
        error = response.get_json()["error"]
        self.assertRegex(error, r"[一-龥]")
        if text:
            self.assertIn(text, error)
        self.assert_no_keys(response)

    def assert_no_keys(self, response):
        for key in (WEB_KEY, ADMIN, ENV_KEY):
            self.assertNotIn(key, response.get_data(as_text=True))

    def test_admin_and_origin_are_independent_guards(self):
        self.assert_error(self.save(headers={**HEADERS, "Authorization": "Bearer bad", "X-Admin": "1"}), 401)
        self.assert_error(self.save(headers={**HEADERS, "Origin": "https://evil.example.test"}), 403)
        self.assert_error(self.save(headers={**HEADERS, "Origin": "null"}), 403)
        self.assert_error(self.save(headers={**HEADERS, "Sec-Fetch-Site": "same-site"}), 403)
        self.assert_error(self.save(headers={**HEADERS, "X-Fooocus-Request": ""}), 403)
        del self.env["FOOOCUS_ADMIN_TOKEN"]
        self.browser = self.new_browser()
        self.assert_error(self.save(), 403, "尚未启用")
        self.assert_error(self.browser.get("/api/settings", headers=HEADERS), 403)
        self.assertFalse(self.directory.exists())
        self.resolve.assert_not_called()
        self.connect.assert_not_called()

    def test_save_is_immediate_private_and_restored_on_app_start(self):
        before = self.browser.get("/api/settings", headers=HEADERS).get_json()
        self.assertEqual((before["source"], before["has_api_key"]), ("env", True))
        response = self.save()
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        self.assert_no_keys(response)
        self.assertEqual(response.get_json(), {"model": "mock-model", "edits_enabled": True,
                                               "mode": "compatible", "base_url": PROVIDER,
                                               "has_api_key": True, "source": "web"})
        self.connect.assert_not_called()  # Saving never makes an Images API request.
        self.assertEqual(stat.S_IMODE(self.directory.stat().st_mode), 0o700)
        settings_file = self.directory / "settings.json"
        self.assertEqual(stat.S_IMODE(settings_file.stat().st_mode), 0o600)
        for browser in (self.browser, self.new_browser()):
            self.assertEqual(browser.get("/api/settings").get_json(), {"model": "mock-model", "edits_enabled": True})
            self.assert_no_keys(browser.get("/"))
            self.assertEqual(browser.get("/api/settings", headers=HEADERS).get_json(), response.get_json())
            raw = MockResponse.json({"data": [{"b64_json": base64.b64encode(png_fixture()).decode()}]}).body
            self.connect.return_value.getresponse.return_value = download_response(200, raw)
            result = browser.post("/generate", headers=HEADERS, data={"prompt": "画一片海"})
            self.assertEqual(result.status_code, 200)
            self.assert_no_keys(result)
            self.connect.assert_called_with("provider.example.test", PUBLIC_ANSWER, timeout=ANY)
            request = self.connect.return_value.request.call_args
            self.assertEqual(request.args, ("POST", "/v1/images/generations"))
            self.assertEqual(json.loads(request.kwargs["body"])["model"], "mock-model")
            self.assertEqual(request.kwargs["headers"]["Authorization"], "Bearer " + WEB_KEY)
        settings_file.chmod(0o644)
        self.assert_error(self.browser.get("/api/settings"), 503, "权限")

    def test_blank_retention_is_limited_to_same_web_target(self):
        self.assert_error(self.save(api_key=""), 400, "新服务商")
        self.assert_error(self.save(api_key=ENV_KEY), 400, "不同")
        self.assertEqual(self.save().status_code, 200)
        self.assertTrue(self.save(api_key="", base_url="https://PROVIDER.example.test:443/v1/", model="new-model")
                        .get_json()["has_api_key"])
        for change in ({"base_url": "https://other.example.test/v1"}, {"mode": "openai"},
                       {"base_url": PROVIDER + "/other"}):
            self.assert_error(self.save(api_key="", **change), 400, "新服务商")
            self.assert_error(self.save(api_key=WEB_KEY, **change), 400, "不同")
        self.assertEqual(self.save(api_key="test-other-provider-key", base_url="https://other.example.test/v1").status_code, 200)
        self.assertEqual(self.browser.get("/api/settings", headers=HEADERS).get_json()["source"], "web")
        self.connect.assert_not_called()

    def test_public_https_only_and_recheck_before_dispatch(self):
        for base in ("http://provider.example.test/v1", "https://127.0.0.1/v1", "https://[::1]/v1",
                     "https://[::ffff:127.0.0.1]/v1", PROVIDER + "?x=1", PROVIDER + "#a",
                     "https://u:p@provider.example.test/v1", "https://provider.example.test:8443/v1",
                     PROVIDER + "/images/edits", PROVIDER + "/../v1", PROVIDER + "/%2e%2e"):
            with self.subTest(base=base):
                self.assert_error(self.save(base_url=base), 400, "公网 HTTPS")
        self.resolve.assert_not_called()
        self.resolve.return_value = [PUBLIC_ANSWER, PRIVATE_ANSWER]
        self.assert_error(self.save(), 400, "公网地址")
        self.resolve.return_value = [PUBLIC_ANSWER]
        self.assertEqual(self.save().status_code, 200)
        generation = lambda: self.browser.post("/generate", headers=HEADERS, data={"prompt": "画一片海"})
        self.resolve.return_value = [PRIVATE_ANSWER]
        self.assert_error(generation(), 502, "公网地址")
        self.connect.assert_not_called()
        self.resolve.return_value = [PUBLIC_ANSWER]
        self.connect.return_value.getresponse.return_value = download_response(
            307, Location="https://other.example.test/v1")
        self.assert_error(generation(), 502)
        self.connect.return_value.request.assert_called_once()

    def test_blank_environment_boots_without_calling_upstream(self):
        browser = create_app().test_client()
        self.assertEqual(browser.get("/").status_code, 200)
        self.assert_error(browser.post("/generate", headers=HEADERS, data={"prompt": "海"}), 502, "尚未配置")
        self.resolve.assert_not_called()
        self.connect.assert_not_called()

    def test_connection_uses_checked_sockaddr_and_hostname_for_tls(self):
        with patch("images_api.ssl.create_default_context", return_value=MagicMock()) as tls, \
                patch("images_api.socket.socket") as socket_factory:
            connection = _PinnedHTTPSConnection("provider.example.test", PUBLIC_ANSWER, timeout=1)
            connection.connect()
            sock = socket_factory.return_value
            sock.connect.assert_called_once_with(PUBLIC_ANSWER[4])
            tls.return_value.wrap_socket.assert_called_once_with(sock, server_hostname="provider.example.test")
            self.resolve.assert_not_called()
