"""Run with python Fooocus/tests/mock_images.py [--port 8765]. No API key is needed."""

import argparse
import base64
import io
import json
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from queue import Queue
from typing import NamedTuple

from PIL import Image


IMAGE_SIZE = (96, 64)
IMAGE_COLOR = (24, 112, 192)


def png_fixture():
    with Image.new("RGB", IMAGE_SIZE, IMAGE_COLOR) as image, io.BytesIO() as output:
        image.save(output, format="PNG")
        return output.getvalue()


class RecordedRequest(NamedTuple):
    method: str
    path: str
    headers: dict[str, str]
    body: bytes


@dataclass
class MockResponse:
    status: int
    body: bytes = b""
    headers: dict[str, str] = field(default_factory=dict)

    @classmethod
    def json(cls, payload, status=200):
        return cls(status, json.dumps(payload).encode("utf-8"), {"Content-Type": "application/json"})


class _ImagesHandler(BaseHTTPRequestHandler):
    def _respond(self):
        length = int(self.headers.get("Content-Length", "0"))
        if not 0 <= length <= 12 * 1024 * 1024:
            self.send_error(413)
            return
        body = self.rfile.read(length)
        if self.server.record_requests:
            self.server.requests.put(RecordedRequest(
                self.command, self.path, {name.lower(): value for name, value in self.headers.items()}, body,
            ))
        response = self.server.responses.get((self.command, self.path))
        if response is None:
            response = MockResponse.json({"error": "Unknown mock endpoint"}, status=404)
        self.send_response(response.status)
        for name, value in response.headers.items():
            self.send_header(name, value)
        self.send_header("Content-Length", str(len(response.body)))
        self.end_headers()
        self.wfile.write(response.body)

    do_GET = do_POST = _respond

    def log_message(self, format, *args):
        pass


class MockImagesServer(ThreadingHTTPServer):
    def __init__(self, port=0, *, responses=None, record_requests=False):
        fixture = MockResponse.json({"data": [{"b64_json": base64.b64encode(png_fixture()).decode("ascii")}]})
        self.responses = {("POST", f"/v1/images/{operation}"): fixture for operation in ("generations", "edits")}
        self.responses.update(responses or {})
        self.record_requests = record_requests
        self.requests = Queue()
        super().__init__(("127.0.0.1", port), _ImagesHandler)

    @property
    def base_url(self):
        return f"http://127.0.0.1:{self.server_port}/v1"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8765, help="loopback HTTP port (default: 8765)")
    args = parser.parse_args()
    with MockImagesServer(args.port) as server:
        print(f"Set OPENAI_BASE_URL={server.base_url} and leave OPENAI_API_KEY empty.", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
