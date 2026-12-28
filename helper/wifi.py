"""Talks to a HuskyLens 2 over WiFi (standard library only).

The camera offers two services on the local network:
  port 3000   MCP server (Model Context Protocol over SSE): take photos, list and open models
  port 80     web server that shares the photo folder at /photo/
"""
import base64
import http.client
import ipaddress
import json
import os
import queue
import re
import socket
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

MCP_PORT, WEB_PORT = (int(p) for p in os.environ.get("HS_CAMERA_PORTS", "3000,80").split(","))
LOOPBACK_OK = os.environ.get("HS_ALLOW_LOOPBACK") == "1"        # for tests/mock_camera.py
PHOTO = re.compile(r"[\w-]{1,80}\.(?:jpe?g|png)", re.I)
RESOLUTIONS = ("640x480", "1280x720", "1920x1080")
MAX_PHOTO = 20 * 1024 * 1024


class CameraError(Exception):
    pass


def parse_address(text):
    """Takes what the camera shows, such as http://192.168.1.34:3000/sse, or a bare IP address."""
    found = re.search(r"(?<!\d)\d{1,3}(?:\.\d{1,3}){3}(?!\d)", text or "")
    try:
        ip = ipaddress.IPv4Address(found[0])
    except (TypeError, ValueError):
        raise CameraError("Enter the address from the camera's MCP Service app, such as 192.168.1.34.") from None
    # Only home and office networks, so the page can't point the helper at the internet
    if not ip.is_private or ip.is_unspecified or ip.is_link_local or (ip.is_loopback and not LOOPBACK_OK):
        raise CameraError(f"{ip} is not an address on your own network.")
    return str(ip)


class Session:
    """One MCP connection. Requests go out over POST, answers come back on the open SSE stream."""

    def __init__(self, ip, timeout=20):
        self.ip, self.timeout, self.next_id, self.inbox = ip, timeout, 0, queue.Queue()
        self.stream = http.client.HTTPConnection(ip, MCP_PORT, timeout=5)
        self.stream.request("GET", "/sse", headers={"Accept": "text/event-stream"})
        self.stream.sock.settimeout(None)       # quiet for long periods; request() has its own limit
        self.sock = self.stream.sock
        self.response = self.stream.getresponse()
        if self.response.status != 200:
            raise CameraError(f"The camera's MCP Service answered {self.response.status}.")
        threading.Thread(target=self._read, daemon=True).start()
        kind, endpoint = self._next(time.monotonic() + 5)
        if kind != "endpoint" or not endpoint.startswith("/"):
            raise CameraError("That device is not a HuskyLens.")
        self.endpoint = endpoint
        info = self.request("initialize", {"protocolVersion": "2024-11-05", "capabilities": {},
                                           "clientInfo": {"name": "ei-huskylens", "version": "2.0"}})
        if "huskylens" not in info.get("serverInfo", {}).get("name", "").lower():
            raise CameraError("That device is not a HuskyLens.")
        self._post({"jsonrpc": "2.0", "method": "notifications/initialized"})

    def _read(self):
        kind, data = "message", []
        try:
            for raw in self.response:
                line = raw.decode("utf-8", "replace").rstrip("\r\n")
                if not line:
                    if data:
                        self.inbox.put((kind, "\n".join(data)))
                    kind, data = "message", []
                elif line.startswith("event:"):
                    kind = line[6:].strip()
                elif line.startswith("data:"):
                    data.append(line[5:].strip())
        except (OSError, ValueError, http.client.HTTPException, AttributeError):
            pass
        self.inbox.put(("closed", ""))

    def _next(self, deadline):
        try:
            kind, data = self.inbox.get(timeout=max(0.01, deadline - time.monotonic()))
        except queue.Empty:
            raise TimeoutError("The camera did not answer in time.") from None
        if kind == "closed":
            raise ConnectionError("The camera closed the connection.")
        return kind, data

    def _post(self, message):
        conn = http.client.HTTPConnection(self.ip, MCP_PORT, timeout=self.timeout)
        try:
            conn.request("POST", self.endpoint, json.dumps(message), {"Content-Type": "application/json"})
            answer = conn.getresponse()
            answer.read()
            if answer.status >= 300:
                raise ConnectionError(f"The camera answered {answer.status}.")
        finally:
            conn.close()

    def request(self, method, params=None):
        self.next_id += 1
        wanted, deadline = self.next_id, time.monotonic() + self.timeout
        self._post({"jsonrpc": "2.0", "id": wanted, "method": method, "params": params or {}})
        while True:
            _, data = self._next(deadline)
            try:
                message = json.loads(data)
            except ValueError:
                continue
            # The camera also sends bare numbers as keep-alives
            if not isinstance(message, dict) or message.get("id") != wanted:
                continue
            if "error" in message:
                raise CameraError(str(message["error"].get("message", message["error"])))
            return message["result"]

    def close(self):
        try:
            self.sock.close()
            self.stream.close()
        except OSError:
            pass


class Camera:
    """The camera at one address. Keeps one session open and reconnects when it drops."""

    def __init__(self, ip):
        self.ip, self.session, self.lock = ip, None, threading.RLock()

    def _tool(self, name, **arguments):
        with self.lock:
            for attempt in (1, 2):
                fresh = self.session is None
                try:
                    if fresh:
                        self.session = Session(self.ip)
                    result = self.session.request("tools/call", {"name": f"self.{name}", "arguments": arguments})
                    break
                except (OSError, http.client.HTTPException) as e:
                    self.close()
                    # Retry only a stale session. A second take_photo after a timeout would take two photos.
                    if fresh or attempt == 2 or isinstance(e, TimeoutError):
                        raise CameraError(f"Can't reach the camera at {self.ip}. Check that it is on, on the same "
                                          "network as this PC, and that MCP Service is switched on.") from e
        if result.get("isError"):
            raise CameraError("The camera reported an error: " + str(result.get("content"))[:200])
        return result.get("content", [])

    def _json(self, name, **arguments):
        try:
            body = json.loads(next(c["text"] for c in self._tool(name, **arguments) if c.get("type") == "text"))
        except (StopIteration, ValueError):
            raise CameraError("The camera gave an answer this app doesn't understand.") from None
        if not isinstance(body, dict) or body.get("ret", "success") != "success":
            raise CameraError("The camera refused: " + str(body)[:200])
        return body

    def close(self):
        with self.lock:
            if self.session:
                self.session.close()
            self.session = None

    def status(self):
        """What answers right now: the photo server and MCP Service are switched on separately."""
        def answers(port):
            try:
                socket.create_connection((self.ip, port), 2).close()
                return True
            except OSError:
                return False
        mcp = self.session is not None or answers(MCP_PORT)
        try:
            count = len(self.photos()) if answers(WEB_PORT) else None
        except CameraError:
            count = None
        return {"address": self.ip, "connected": count is not None, "photos": count, "mcp": mcp and count is not None}

    # ---- photos

    def _get(self, path, limit=MAX_PHOTO):
        try:
            with urllib.request.urlopen(f"http://{self.ip}:{WEB_PORT}{path}", timeout=10) as r:
                data = r.read(limit + 1)
        except (OSError, http.client.HTTPException) as e:
            raise CameraError(f"Can't read photos from the camera at {self.ip}: {e}") from e
        if len(data) > limit:
            raise CameraError("The camera sent a file that is too large.")
        return data

    def photos(self):
        """{file name: size} for every photo on the camera."""
        page = self._get("/photo/", 2 * 1024 * 1024).decode("utf-8", "replace")
        rows = re.findall(r'<a href="([^"/]+)">.*?</a>\s+\S+\s+\S+\s+(\d+)', page)
        return {name: int(size) for name, size in rows if PHOTO.fullmatch(name)}

    def fetch(self, name, folder):
        if not PHOTO.fullmatch(name):
            raise CameraError("Unexpected photo name from the camera.")
        data = b""
        for _ in range(20):                      # a photo can be listed before it is fully written
            try:
                data = self._get(f"/photo/{name}")
            except CameraError as e:
                if not isinstance(e.__cause__, urllib.error.HTTPError):
                    raise
            if data.endswith(b"\xff\xd9") or data.startswith(b"\x89PNG"):
                break
            time.sleep(0.15)
        else:
            raise CameraError(f"{name} did not arrive complete.")
        part = Path(folder) / f"{name}.part"
        part.write_bytes(data)
        part.replace(Path(folder) / name)

    def pull(self, folder, skip=()):
        """Copies photos that aren't in the folder yet. `skip` holds (name, size) pairs to leave out."""
        skipped = 0
        for name, size in self.photos().items():
            local = Path(folder) / name
            if not local.exists() or local.stat().st_size != size:
                if (name, size) in skip:
                    skipped += 1
                else:
                    self.fetch(name, folder)
        return skipped

    def take_photo(self, resolution, folder):
        if resolution not in RESOLUTIONS:
            raise CameraError("Unknown photo size.")
        name = self._json("multimedia_control.take_photo", resolution=resolution).get("filename", "")
        self.fetch(name, folder)
        return name

    def preview(self, clean=False):
        """A 640x480 JPEG of what the camera sees. The model running on the camera draws its boxes on it,
        so `clean` first returns the camera to its main menu, where no model runs. Nothing is saved."""
        running = self.current()
        if clean and running:
            self._main_menu()
            running = 0
        for part in self._tool("get_recognition_result", algorithm=running):
            if part.get("type") == "image" and part.get("mimeType") == "image/jpeg":
                return base64.b64decode(part["data"])
        raise CameraError("The camera sent no picture.")

    # ---- models

    def current(self):
        return (self._json("manage_applications.current_application").get("algorithms") or [0])[0]

    def _main_menu(self):
        self._json("manage_applications.switch_application", algorithm="Main Menu")
        for _ in range(25):
            if self.current() == 0:
                return
            time.sleep(0.2)
        raise CameraError("Go back to the main menu on the camera, then try again.")

    def models(self):
        """Models the user installed. The built-in ones have ids below 128."""
        apps = self._json("manage_applications.application_list").get("algorithms", [])
        return [a["name_en"] for a in apps if a.get("id", 0) >= 128]

    def open_model(self, name):
        if name not in self.models():
            raise CameraError(f"{name} is not installed on the camera.")
        self._json("manage_applications.switch_application", algorithm=name)
