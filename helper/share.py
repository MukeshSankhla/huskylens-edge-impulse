"""Offers one model package to the camera on the local network, for its Online Installation.

The camera scans a QR code that holds a plain link to the package. Unlike the helper itself
this server is reachable from the network, so it is kept as small as possible: one file, at one
random address, for the camera's own IP address only, for ten minutes.
"""
import re
import secrets
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MINUTES = 10


class Share:
    def __init__(self, package, camera_ip, minutes=MINUTES):
        self.package, self.state, self.ends = package.name, "waiting", time.monotonic() + minutes * 60
        data, share = package.read_bytes(), self
        # The address this PC uses to talk to the camera
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect((camera_ip, 9))
            own_ip = s.getsockname()[0]
        path = f"/{secrets.token_urlsafe(9)}/{package.name}"

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                if self.client_address[0] != camera_ip or self.path != path:
                    return self.send_error(404)
                first, last = 0, len(data) - 1
                part = re.fullmatch(r"bytes=(\d+)-(\d*)", self.headers.get("Range", ""))
                if part and int(part[1]) <= last:
                    first, last = int(part[1]), min(int(part[2] or last), last)
                else:
                    part = None
                self.send_response(206 if part else 200)
                self.send_header("Content-Type", "application/zip")
                self.send_header("Content-Length", str(last - first + 1))
                self.send_header("Accept-Ranges", "bytes")
                if part:
                    self.send_header("Content-Range", f"bytes {first}-{last}/{len(data)}")
                self.end_headers()
                if self.command == "HEAD":
                    return
                share.state = "downloading"
                self.wfile.write(data[first:last + 1])
                if last == len(data) - 1:
                    share.state = "downloaded"

            do_HEAD = do_GET

            def log_message(self, *args):
                pass

        self.server = ThreadingHTTPServer((own_ip, 0), Handler)
        self.url = f"http://{own_ip}:{self.server.server_port}{path}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.timer = threading.Timer(minutes * 60, self.stop)
        self.timer.daemon = True
        self.timer.start()

    def stop(self):
        self.timer.cancel()
        if self.state != "downloaded":
            self.state = "stopped"
        self.ends = time.monotonic()
        self.server.shutdown()
        self.server.server_close()

    def status(self):
        return {"state": self.state, "package": self.package,
                "seconds_left": max(0, round(self.ends - time.monotonic()))}

    def qr(self):
        import cv2
        code = cv2.QRCodeEncoder.create().encode(self.url)
        code = cv2.copyMakeBorder(code, 3, 3, 3, 3, cv2.BORDER_CONSTANT, value=255)
        code = cv2.resize(code, None, fx=10, fy=10, interpolation=cv2.INTER_NEAREST)
        return cv2.imencode(".png", code)[1].tobytes()
