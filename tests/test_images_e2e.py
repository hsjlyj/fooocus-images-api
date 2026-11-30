import base64
from email import policy
from email.parser import BytesParser
from http.client import HTTPResponse
import io
import json
import os
from queue import Empty
import socket
from threading import Thread
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from PIL import Image

try:
    from Fooocus import images_api
    from Fooocus.tests.mock_images import IMAGE_COLOR, IMAGE_SIZE, MockImagesServer, MockResponse, png_fixture
    from Fooocus.webui import create_app
except ModuleNotFoundError as exc:
    if exc.name != "Fooocus":
        raise
    import images_api
    from tests.mock_images import IMAGE_COLOR, IMAGE_SIZE, MockImagesServer, MockResponse, png_fixture
    from webui import create_app


GENERATIONS = "/v1/images/generations"
EDITS = "/v1/images/edits"
REQUEST_HEADER = {"X-Fooocus-Request": "1", "Sec-Fetch-Site": "same-origin"}
MOCK_KEY = "not-a-real-key"
RESULT_HOST = "images.example.test"
RESULT_ADDRESS = "93.184.216.34"  # Synthetic DNS answer; TCP to this address is forbidden in the tests.


def download_response(status, content=b"", **headers):
    headers = {"Content-Length": str(len(content)), **headers}
    head = f"HTTP/1.1 {status} Mock\r\n" + "".join(f"{key}: {value}\r\n" for key, value in headers.items())
    wire = head.encode("ascii") + b"\r\n" + content
    response = HTTPResponse(SimpleNamespace(makefile=lambda *_: io.BytesIO(wire)))
    response.begin()
    return response


class ImagesEndToEndTests(unittest.TestCase):
    def setUp(self):
        self.upstream = MockImagesServer(record_requests=True)
        self.addCleanup(self.upstream.server_close)
        thread = Thread(target=self.upstream.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(self.upstream.shutdown)
        self.enterContext(patch.dict(os.environ, {
            "OPENAI_API_KEY": MOCK_KEY,
            "OPENAI_BASE_URL": self.upstream.base_url,
            "FOOOCUS_IMAGE_TIMEOUT": "5",
        }, clear=True))
        self.result_addresses = (RESULT_ADDRESS,)
        self.original_getaddrinfo = socket.getaddrinfo
        self.resolve = self.enterContext(patch.object(socket, "getaddrinfo", side_effect=self.resolve_test_host))
        original_connect = socket.socket.connect

        def connect_to_mock_only(sock, address):
            self.assertEqual(address, self.upstream.server_address, "Attempted a connection outside the loopback mock")
            return original_connect(sock, address)

        self.enterContext(patch.object(socket.socket, "connect", connect_to_mock_only))
        self.download = self.enterContext(patch.object(images_api, "_PinnedHTTPSConnection"))

    def resolve_test_host(self, host, port, *args, **kwargs):
        if host == self.upstream.server_address[0]:
            return self.original_getaddrinfo(host, port, *args, **kwargs)
        self.assertEqual(host, RESULT_HOST, "Unexpected host passed to DNS")
        return [
            (socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", (address, port))
            for address in self.result_addresses
        ]

    def browser(self, **settings):
        with patch.dict(os.environ, settings):
            app = create_app(images_api.Config.from_env())
        app.testing = True
        return app.test_client()

    def post(self, client, *, prompt="Paint a blue rectangle", size=None, image=False):
        data = {"prompt": prompt}
        if size is not None:
            data["size"] = size
        if image:
            data["image"] = (io.BytesIO(png_fixture()), "local-file.png", "image/png")
        return client.post("/generate", data=data, headers=REQUEST_HEADER)

    def expect_request(self, path):
        try:
            request = self.upstream.requests.get_nowait()
        except Empty:
            self.fail(f"Mock did not receive POST {path}")
        self.assertEqual((request.method, request.path), ("POST", path))
        self.assertEqual(request.headers.get("authorization"), f"Bearer {MOCK_KEY}")
        self.assertTrue(self.upstream.requests.empty(), "Unexpected additional requests to the mock")
        return request

    def expect_json(self, path, expected):
        request = self.expect_request(path)
        self.assertEqual(request.headers["content-type"].split(";", 1)[0], "application/json")
        self.assertEqual(json.loads(request.body), expected)

    def expect_multipart(self, expected_fields, image_field):
        request = self.expect_request(EDITS)
        content_type = request.headers["content-type"].encode("ascii")
        mime = BytesParser(policy=policy.default).parsebytes(
            b"Content-Type: " + content_type + b"\r\nMIME-Version: 1.0\r\n\r\n" + request.body
        )
        self.assertEqual(mime.get_content_type(), "multipart/form-data")
        parts = list(mime.iter_parts())
        names = [part.get_param("name", header="content-disposition") for part in parts]
        self.assertCountEqual(names, [*expected_fields, image_field])
        fields = {}
        for name, part in zip(names, parts):
            self.assertEqual(part.get_content_disposition(), "form-data")
            if name == image_field:
                self.assertEqual(part.get_filename(), "input.png")
                self.assertEqual(part.get_content_type(), "image/png")
                self.assert_png(part.get_payload(decode=True))
            else:
                self.assertIsNone(part.get_filename())
                fields[name] = part.get_payload(decode=True).decode("utf-8")
        self.assertEqual(fields, expected_fields)

    def assert_png(self, content):
        with Image.open(io.BytesIO(content)) as image:
            self.assertEqual(image.format, "PNG")
            self.assertEqual(image.size, IMAGE_SIZE)
            self.assertEqual(image.convert("RGB").getpixel((0, 0)), IMAGE_COLOR)

    def expect_image(self, response):
        self.assertEqual(response.status_code, 200)
        payload = response.get_json()
        self.assertEqual(len(payload["images"]), 1)
        prefix, encoded = payload["images"][0]["data_url"].split(",", 1)
        self.assertEqual(prefix, "data:image/png;base64")
        self.assert_png(base64.b64decode(encoded, validate=True))

    def expect_error(self, response, status):
        self.assertEqual(response.status_code, status)
        payload = response.get_json()
        self.assertEqual(set(payload), {"error"})
        self.assertIsInstance(payload["error"], str)
        self.assertTrue(payload["error"].strip())
        return payload["error"]

    def return_url(self, url):
        self.upstream.responses["POST", GENERATIONS] = MockResponse.json({"data": [{"url": url}]})

    def test_official_generation_uses_json_without_response_format(self):
        prompt = "Paint a blue rectangle: café"
        self.expect_image(self.post(self.browser(), prompt=prompt, size="1024x1024"))
        self.expect_json(GENERATIONS, {"model": "gpt-image-1.5", "prompt": prompt, "n": 1, "size": "1024x1024"})
        self.download.assert_not_called()

    def test_official_edit_uses_multipart_image_array_and_omits_unsupplied_size(self):
        prompt = "Change the background"
        self.expect_image(self.post(self.browser(), prompt=prompt, image=True))
        self.expect_multipart({"model": "gpt-image-1.5", "prompt": prompt, "n": "1"}, "image[]")

    def test_compatible_generation_only_sends_response_format_when_configured(self):
        for response_format in (None, "b64_json"):
            with self.subTest(response_format=response_format):
                settings = {"FOOOCUS_IMAGES_MODE": "compatible", "OPENAI_IMAGE_MODEL": "mock-model"}
                expected = {"model": "mock-model", "prompt": "Blue rectangle", "n": 1}
                if response_format is not None:
                    settings["FOOOCUS_IMAGE_RESPONSE_FORMAT"] = response_format
                    expected["response_format"] = response_format
                self.expect_image(self.post(self.browser(**settings), prompt=expected["prompt"]))
                self.expect_json(GENERATIONS, expected)

    def test_compatible_edits_require_opt_in_and_use_configured_image_field(self):
        settings = {"FOOOCUS_IMAGES_MODE": "compatible", "OPENAI_IMAGE_MODEL": "mock-model"}
        self.expect_error(self.post(self.browser(**settings), image=True), 400)
        self.assertTrue(self.upstream.requests.empty())
        settings["FOOOCUS_ENABLE_EDITS"] = "1"
        for image_field in (None, "source_image"):
            with self.subTest(image_field=image_field):
                if image_field is not None:
                    settings["FOOOCUS_EDIT_IMAGE_FIELD"] = image_field
                self.expect_image(self.post(self.browser(**settings), prompt="Edit this", size="auto", image=True))
                self.expect_multipart(
                    {"model": "mock-model", "prompt": "Edit this", "n": "1", "size": "auto"}, image_field or "image"
                )

    def test_browser_guard_rejects_missing_header_and_cross_origin(self):
        client = self.browser()
        for headers in ({}, {**REQUEST_HEADER, "Sec-Fetch-Site": "cross-site"}):
            with self.subTest(headers=headers):
                self.expect_error(client.post("/generate", data={"prompt": "A square"}, headers=headers), 403)
                self.assertTrue(self.upstream.requests.empty())

    def test_provider_failure_does_not_expose_upstream_body_or_credentials(self):
        provider_body = f"private diagnostic trace for {MOCK_KEY} at {self.upstream.base_url}"
        self.upstream.responses["POST", GENERATIONS] = MockResponse.json({"error": {"message": provider_body}}, status=401)
        response = self.post(self.browser(), prompt="sensitive user prompt")
        self.expect_error(response, 502)
        for secret in ("private diagnostic trace", MOCK_KEY, self.upstream.base_url, "sensitive user prompt"):
            self.assertNotIn(secret, response.get_data(as_text=True))
        self.expect_request(GENERATIONS)

    def test_provider_post_does_not_follow_redirects(self):
        self.upstream.responses["POST", GENERATIONS] = MockResponse(307, headers={"Location": EDITS})
        self.expect_error(self.post(self.browser()), 502)
        self.expect_request(GENERATIONS)

    def test_url_result_requires_an_exact_allowlisted_https_host(self):
        for allowlist, url in (
            ("", f"https://{RESULT_HOST}/example.png"),
            ("example.test", f"https://{RESULT_HOST}/example.png"),
            (RESULT_HOST, f"http://{RESULT_HOST}/example.png"),
            (RESULT_HOST, f"https://{RESULT_HOST}:444/example.png"),
        ):
            with self.subTest(allowlist=allowlist, url=url):
                self.resolve.reset_mock()
                self.return_url(url)
                response = self.post(self.browser(FOOOCUS_RESULT_HOSTS=allowlist))
                self.expect_error(response, 502)
                self.expect_request(GENERATIONS)
                self.assertNotIn(RESULT_HOST, [call.args[0] for call in self.resolve.call_args_list])
                self.download.assert_not_called()

    def test_allowlisted_result_host_still_rejects_private_dns(self):
        client = self.browser(FOOOCUS_RESULT_HOSTS=RESULT_HOST)
        self.return_url(f"https://{RESULT_HOST}/example.png")
        for addresses in (("127.0.0.1",), ("10.23.45.67",), (RESULT_ADDRESS, "10.23.45.67")):
            with self.subTest(addresses=addresses):
                self.result_addresses = addresses
                self.resolve.reset_mock()
                self.expect_error(self.post(client), 502)
                self.expect_request(GENERATIONS)
                self.assertIn(RESULT_HOST, [call.args[0] for call in self.resolve.call_args_list])
                self.download.assert_not_called()

    def expect_one_download(self, path):
        self.download.assert_called_once()
        host, address = self.download.call_args.args[:2]
        self.assertEqual(host, RESULT_HOST)
        self.assertEqual(address[4], (RESULT_ADDRESS, 443))
        request = self.download.return_value.request
        request.assert_called_once()
        self.assertEqual(request.call_args.args[:2], ("GET", path))
        self.download.return_value.getresponse.assert_called_once_with()
        self.download.return_value.close.assert_called_once_with()

    def test_allowlisted_url_is_fetched_without_leaking_provider_authorization(self):
        path = "/example.png?signature=mock"
        self.return_url(f"https://{RESULT_HOST}{path}")
        self.download.return_value.getresponse.return_value = download_response(
            200, png_fixture(), **{"Content-Type": "image/png"}
        )
        self.expect_image(self.post(self.browser(FOOOCUS_RESULT_HOSTS=RESULT_HOST)))
        self.expect_request(GENERATIONS)
        self.expect_one_download(path)
        request = self.download.return_value.request.call_args
        headers = request.kwargs.get("headers", {})
        self.assertNotIn("authorization", {name.lower() for name in headers})

    def test_approved_download_does_not_follow_even_same_host_redirects(self):
        self.return_url(f"https://{RESULT_HOST}/example.png")
        self.download.return_value.getresponse.return_value = download_response(
            302, Location=f"https://{RESULT_HOST}/redirected.png"
        )
        self.expect_error(self.post(self.browser(FOOOCUS_RESULT_HOSTS=RESULT_HOST)), 502)
        self.expect_request(GENERATIONS)
        self.expect_one_download("/example.png")


if __name__ == "__main__":
    unittest.main()
