"""Fake HuskyLens 2 on WiFi, for tests without the camera.

    python tests/mock_camera.py [nomcp]      MCP on 127.0.0.1:3900, photos on 127.0.0.1:3980

Start the helper with HS_ALLOW_LOOPBACK=1 HS_CAMERA_PORTS=3900,3980 and connect to 127.0.0.1.
"""
import base64, json, os, queue, sys, threading, time, uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit
import cv2, numpy as np

photos, sessions, state = {}, {}, {"app": 0, "n": 0}
scene = cv2.imread(os.environ["HS_SCENE"]) if os.environ.get("HS_SCENE") else None      # 640x480 picture for the live view
if scene is not None: scene = cv2.resize(scene, (640, 480))
apps = {0: "Main Menu", 2: "Object Recognition", 128: "Ruler"}

def picture(w, h, boxed=False):
    state["n"] += 1
    im = np.full((h, w, 3), (200, 190, 170), np.uint8)
    x = int(w * (.2 + .04 * (state["n"] % 10)))
    if h == 480 and scene is not None: im = scene.copy()
    else: cv2.rectangle(im, (x, h // 3), (x + w // 4, 2 * h // 3), (60, 90, 200), -1)
    if boxed: cv2.rectangle(im, (x - 5, h // 3 - 5), (x + w // 4 + 5, 2 * h // 3 + 5), (0, 255, 0), 3)
    return cv2.imencode(".jpg", im)[1].tobytes()

for i in range(3): photos[f"20260101_12000{i}.jpg"] = picture(1280, 720)

def tool(name, a):
    ok = lambda **k: [{"type": "text", "text": json.dumps({"ret": "success", **k})}]
    name = name.removeprefix("self.")
    if name.endswith("application_list"): return ok(algorithms=[{"id": i, "name_en": n} for i, n in apps.items()])
    if name.endswith("current_application"): return ok(algorithms=[state["app"]])
    if name.endswith("switch_application"):
        state["app"] = next(i for i, n in apps.items() if n == a["algorithm"]); return ok()
    if name.endswith("take_photo"):
        file = f"20260102_{len(photos):06d}.jpg"; photos[file] = picture(*map(int, a["resolution"].split("x"))); return ok(filename=file)
    if name == "get_recognition_result":
        return [{"type": "image", "mimeType": "image/jpeg", "data": base64.b64encode(picture(640, 480, state["app"] > 0)).decode()}, {"type": "text", "text": "[]"}]

class Mcp(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path != "/sse": return self.send_error(404)
        sid, q = uuid.uuid4().hex, queue.Queue(); sessions[sid] = q
        self.send_response(200); self.send_header("Content-Type", "text/event-stream"); self.end_headers()
        self.wfile.write(f"event: endpoint\ndata: /message?session_id={sid}\n\n".encode())
        while True:
            try: m = q.get(timeout=1)
            except queue.Empty: m = 1                  # the real camera sends bare numbers too
            try: self.wfile.write(f"event: message\ndata: {json.dumps(m)}\n\n".encode()); self.wfile.flush()
            except OSError: return
    def do_POST(self):
        m = json.loads(self.rfile.read(int(self.headers["Content-Length"]))); q = sessions[parse_qs(urlsplit(self.path).query)["session_id"][0]]
        self.send_response(202); self.send_header("Content-Length", "0"); self.end_headers()
        if "id" not in m: return
        r = {"serverInfo": {"name": "Huskylens MCP Server"}} if m["method"] == "initialize" else {"isError": False, "content": tool(m["params"]["name"], m["params"]["arguments"])}
        q.put({"jsonrpc": "2.0", "id": m["id"], "result": r})
    def log_message(self, *a): pass

class Web(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path.startswith("/install/"): apps[200] = self.path[9:].replace("_", " "); self.path = "/photo/"      # test only
        name = self.path.removeprefix("/photo/")
        body = photos.get(name) if name else "".join(f'<a href="{n}">{n}</a>    28-Dec-2026 12:57    {len(b)}\r\n' for n, b in photos.items()).encode()
        if body is None: return self.send_error(404)
        self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def log_message(self, *a): pass

if __name__ == "__main__":
    threading.Thread(target=ThreadingHTTPServer(("127.0.0.1", 3980), Web).serve_forever, daemon=True).start()
    if "nomcp" in sys.argv: threading.Event().wait()
    ThreadingHTTPServer(("127.0.0.1", 3900), Mcp).serve_forever()
