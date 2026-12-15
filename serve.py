"""No-cache static HTTP server for Studio Galt SLERP Dictionary Combiner.
Prevents Chromium/Edge/Firefox from serving stale ES modules after edits."""

import http.server
import socketserver
import sys
from pathlib import Path

WEB_DIR = Path(__file__).resolve().parent / "web"
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8765


class NoCacheHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(WEB_DIR), **kwargs)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        super().end_headers()


class ReusableTCPServer(socketserver.TCPServer):
    allow_reuse_address = True


if __name__ == "__main__":
    print(f"Serving {WEB_DIR} at http://127.0.0.1:{PORT}/ (no-cache)", flush=True)
    with ReusableTCPServer(("127.0.0.1", PORT), NoCacheHandler) as httpd:
        httpd.serve_forever()
