"""Local helper for the HuskyLens 2 extension. Serves the page and talks to the camera
over USB (camera.ps1) or WiFi (wifi.py).

    python helper/server.py            http://localhost:8080

Only listens on this computer. The one exception is share.py, which offers a single model to the
camera while a QR install is open. The Edge Impulse API key stays in the page and is
never sent here.
"""
import base64
import ctypes
import io
import functools
import json
import os
import re
import subprocess
import tempfile
import threading
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

import package
import wifi
from classify import Classifier
from share import Share

HERE = Path(__file__).resolve().parent
PAGE = HERE.parent / "extension"
# Short paths: Explorer's copy and nncase both fail on very long ones
DATA = Path(os.environ.get("HS_DATA") or Path.home() / "HuskyLensEI").resolve()
PHOTOS, PACKAGES = DATA / "photos", DATA / "packages"
SETTINGS = DATA / "settings.json"
BUILDS = DATA / "builds.json"           # installer file -> the training it was built from
ORIGINS = DATA / "origins.json"         # websites the user allowed to use this helper
DELETED = DATA / "deleted.json"         # photos the user deleted here, so copying doesn't bring them back
SAMPLE = Path(os.environ.get("HS_SAMPLE") or HERE / "sample.zip")        # cat and dog model, for trying things out
PORT = int(os.environ.get("PORT", 8080))
STUDIO = os.environ.get("STUDIO_ORIGIN", "https://studio.edgeimpulse.com")
INGESTION = os.environ.get("INGESTION_ORIGIN", "https://ingestion.edgeimpulse.com")
HOSTS = {f"localhost:{PORT}", f"127.0.0.1:{PORT}"}
OWN = {f"http://{host}" for host in HOSTS}
BRIDGE = {"bridge.html", "bridge.js"}    # the helper's own window, for a page served from a website
MAX_BUNDLE = 200 * 1024 * 1024
TYPES = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
         ".css": "text/css; charset=utf-8", ".woff2": "font/woff2", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp"}
CSP = "; ".join(["default-src 'self'", "base-uri 'self'", f"connect-src 'self' {STUDIO} {INGESTION}",
                 "form-action 'self'", f"frame-ancestors 'self' {STUDIO}", "img-src 'self' data: blob:",
                 "object-src 'none'", "script-src 'self'", "style-src 'self'"])

camera_lock = threading.Lock()
job_lock = threading.Lock()
job = {"state": "idle", "log": []}


def camera(action, path=None, photos=()):
    """`photos` are (name, size) pairs for camera.ps1's -List."""
    command = ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(HERE / "camera.ps1"), action]
    if path:
        command += ["-Path", str(path)]
    listed = None
    if photos:
        handle, listed = tempfile.mkstemp(suffix=".json", prefix="hs-photos-", dir=DATA)
        with os.fdopen(handle, "w", encoding="utf-8") as f:
            json.dump([{"name": n, "size": s} for n, s in photos], f)
        command += ["-List", listed]
    try:
        with camera_lock:
            run = subprocess.run(command, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=900)
    finally:
        if listed:
            Path(listed).unlink(missing_ok=True)
    try:
        return json.loads(run.stdout.strip().splitlines()[-1])
    except (IndexError, ValueError):
        return {"error": (run.stderr or "The camera script gave no answer.").strip()[-400:]}


def load_settings():
    try:
        settings = json.loads(SETTINGS.read_text("utf-8"))
        return settings if isinstance(settings, dict) else {}
    except (OSError, ValueError):
        return {}


class Wifi:
    """The camera chosen for WiFi and the package being offered to it."""
    camera = None
    share = None
    lock = threading.Lock()

    @classmethod
    def connect(cls, address):
        found = wifi.Camera(wifi.parse_address(address))
        status = found.status()
        if not status["connected"]:
            raise wifi.CameraError(f"No HuskyLens at {found.ip}. Check that it is on and on the same network as this PC.")
        if status["mcp"]:
            found.current()                     # proves it is a HuskyLens
        with cls.lock:
            old, cls.camera = cls.camera, found
        if old:
            old.close()
        cls.end_share()
        SETTINGS.write_text(json.dumps({"camera": found.ip}), "utf-8")
        return status

    @classmethod
    def get(cls):
        if not cls.camera:
            raise wifi.CameraError("Connect to the camera over WiFi first.")
        return cls.camera

    @classmethod
    def end_share(cls):
        with cls.lock:
            old, cls.share = cls.share, None
        if old:
            old.stop()

    @classmethod
    def start_share(cls, file):
        ip = cls.get().ip
        cls.end_share()
        with cls.lock:
            cls.share = Share(file, ip)
            return cls.share.status()


def local_photos():
    return sorted((p.name for p in PHOTOS.iterdir() if wifi.PHOTO.fullmatch(p.name)), reverse=True)


def deleted_photos():
    try:
        return {(str(n), int(s)) for n, s in json.loads(DELETED.read_text("utf-8"))}
    except (OSError, ValueError, TypeError):
        return set()


class FileOperation(ctypes.Structure):
    _fields_ = [("window", ctypes.c_void_p), ("action", ctypes.c_uint), ("source", ctypes.c_wchar_p),
                ("target", ctypes.c_wchar_p), ("flags", ctypes.c_ushort), ("aborted", ctypes.c_int),
                ("names", ctypes.c_void_p), ("title", ctypes.c_wchar_p)]


def recycle(files):
    """Moves files to the Windows Recycle Bin."""
    paths = ctypes.create_unicode_buffer("\0".join(map(str, files)) + "\0")
    # 3 = delete; flags = allow undo, no confirmation, silent, no error window
    operation = FileOperation(None, 3, ctypes.cast(paths, ctypes.c_wchar_p), None, 0x454, 0, None, None)
    code = ctypes.windll.shell32.SHFileOperationW(ctypes.byref(operation))
    if code or operation.aborted or any(f.exists() for f in files):
        raise ValueError("Windows could not move every photo to the Recycle Bin.")


def delete_photos(names, from_camera):
    """Deletes gallery photos. The camera goes first: if that fails, the copies here are still safe."""
    known = set(local_photos())
    if not isinstance(names, list) or not names or not all(isinstance(n, str) and n in known for n in names):
        raise ValueError("The gallery has changed. Reload the page and try again.")
    files = [PHOTOS / n for n in dict.fromkeys(names)]
    photos = {(f.name, f.stat().st_size) for f in files}
    removed = 0
    if from_camera:
        result = camera("delete", photos=photos)
        if "error" in result:
            raise ValueError(f"No photos were deleted on this PC. {result['error']}")
        removed = result["deleted"]
    DELETED.write_text(json.dumps(sorted(deleted_photos() | photos)), "utf-8")
    recycle(files)
    return {"photos": local_photos(), "deleted": len(files), "camera_deleted": removed}


def packages():
    """Installers built so far, newest first."""
    found = sorted(PACKAGES.glob("*.zip"), key=lambda p: p.stat().st_mtime, reverse=True)
    sources = build_sources()
    return [{"file": p.name, "app": p.name.split("-YOLO")[0], "built": int(p.stat().st_mtime),
             "classes": package_classes(p.name, p.stat().st_mtime), "source": sources.get(p.name)} for p in found]


def allowed_origins():
    try:
        return [o for o in json.loads(ORIGINS.read_text("utf-8")) if isinstance(o, str)]
    except (OSError, ValueError, TypeError):
        return []


def allow_origin(origin):
    if not re.fullmatch(r"https://[a-z0-9.-]+(:\d+)?|http://([a-z0-9-]+\.)?localhost(:\d+)?", origin):
        raise ValueError("Only https websites can be allowed.")
    ORIGINS.write_text(json.dumps(sorted({*allowed_origins(), origin})), "utf-8")
    return {"origins": allowed_origins()}


def build_sources():
    try:
        return json.loads(BUILDS.read_text("utf-8"))
    except (OSError, ValueError):
        return {}


@functools.lru_cache(maxsize=256)
def package_classes(name, changed):
    try:
        with zipfile.ZipFile(PACKAGES / name) as z:
            return json.loads(z.read("conf.json"))["conf"]["model_attach"]["classes"]["en"]
    except (OSError, ValueError, KeyError, TypeError, zipfile.BadZipFile):
        return []


def find_package(name):
    for p in PACKAGES.glob("*.zip"):            # compare names, never build a path from input
        if p.name == name:
            return p
    raise ValueError("That model is not on this PC any more. Build it again.")


classifier = None


def load_classifier(bundle, name):
    global classifier
    try:
        classifier = Classifier(bundle, name)
    except (zipfile.BadZipFile, KeyError):
        raise ValueError("That file is not a HuskyLens model bundle.") from None
    return {"name": classifier.name, "classes": classifier.classes, "size": classifier.size}


def live_result(query):
    """One camera picture with what the model on this PC finds in it."""
    if not classifier:
        raise ValueError("Load a model first.")
    threshold = min(0.95, max(0.05, float(query.get("threshold", 0.5))))
    picture = Wifi.get().preview(clean=True)
    boxes, ms = classifier.run(picture, threshold)
    return {"image": base64.b64encode(picture).decode(), "boxes": boxes, "ms": ms}


def sample_info():
    if not SAMPLE.is_file():
        raise ValueError("The cat and dog sample is missing from the helper folder.")
    with zipfile.ZipFile(SAMPLE) as z:
        return {"classes": list(json.loads(z.read("data.yaml"))["names"].values()),
                "installable": any(n.startswith("images/train/") for n in z.namelist())}


def block_ids():
    """Ids the learning block got when it was pushed from this PC, as edge-impulse-blocks saved them."""
    ids = []
    for file in (HERE.parent / "learning-block" / ".ei-block-config", *HERE.parent.glob(".ei-block-config*")):
        try:
            for entry in json.loads(file.read_text("utf-8"))["config"].values():
                ids.append({"id": int(entry["id"]), "organizationId": int(entry["organizationId"])})
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            continue
    return ids


def build(bundle, name, threshold, source):
    try:
        built = package.build(bundle, name, PACKAGES, threshold, job["log"].append)
        BUILDS.write_text(json.dumps({**build_sources(), built.name: source}), "utf-8")
        job.update(package=built.name, state="done")
    except package.dp.PreparationError as e:
        job.update(state="failed", error=f"The dataset can't be used: {e.code} {e.details or ''}".strip())
    except Exception as e:
        job.update(state="failed", error=str(e))
    finally:
        Path(bundle).unlink(missing_ok=True)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def reply(self, status, body, kind="application/json", csp=CSP):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(status)
        for key, value in {"Content-Type": kind, "Content-Length": len(data), "Content-Security-Policy": csp,
                           "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
                           "Cross-Origin-Resource-Policy": "same-origin", "Cache-Control": "no-cache"}.items():
            self.send_header(key, str(value))
        if self.website():
            self.send_header("Access-Control-Allow-Origin", self.website())
            self.send_header("Vary", "Origin")
        self.end_headers()
        self.wfile.write(data)

    def website(self):
        """The website this request comes from, if the user allowed it."""
        origin = self.headers.get("Origin")
        return origin if origin and origin not in OWN and origin in allowed_origins() else None

    def do_OPTIONS(self):
        """A browser asks whether a website may call the helper."""
        if self.headers.get("Host") not in HOSTS or not self.website():
            return self.refuse(403, "Not allowed")
        self.send_response(204)
        for key, value in {"Access-Control-Allow-Origin": self.website(), "Vary": "Origin", "Access-Control-Allow-Methods": "GET, POST",
                           "Access-Control-Allow-Headers": "x-huskylens, content-type", "Access-Control-Allow-Private-Network": "true",
                           "Access-Control-Allow-Local-Network": "true"}.items():
            self.send_header(key, value)
        self.end_headers()

    def allowed(self):
        # Host check stops DNS rebinding. The custom header stops other websites:
        # browsers won't let them send it without the approval do_OPTIONS gives to allowed ones.
        if self.headers.get("Host") not in HOSTS:
            return False
        origin = self.headers.get("Origin")
        if origin and origin not in OWN and not self.website():
            return False
        return not self.path.startswith("/helper/") or self.headers.get("X-HuskyLens") == "1"

    def refuse(self, status, message):
        self.close_connection = True      # any request body is left unread
        self.reply(status, {"error": message})

    def do_GET(self):
        if not self.allowed():
            return self.refuse(403, "Not allowed")
        path = unquote(urlsplit(self.path).path)
        if path.startswith("/helper/") and not path.startswith("/helper/photos/"):
            query = {k: v[0] for k, v in parse_qs(urlsplit(self.path).query).items()}
            return self.answer(self.get_helper, path.removeprefix("/helper/"), query)
        if path.startswith("/helper/photos/"):
            root, name = PHOTOS, path.removeprefix("/helper/photos/")
        else:
            name = path.lstrip("/") or "index.html"
            root = HERE if name in BRIDGE else PAGE
        file = (root / name).resolve()
        if file.parent != root or not file.is_file() or file.suffix.lower() not in TYPES:
            return self.reply(404, {"error": "Not found"})
        # Nothing may frame the window where websites are allowed
        csp = re.sub(r"frame-ancestors [^;]*", "frame-ancestors 'none'", CSP) if root == HERE else CSP
        self.reply(200, file.read_bytes(), TYPES[file.suffix.lower()], csp)

    def answer(self, handle, *args):
        """Runs a route. Expected problems become a message for the page."""
        try:
            result = handle(*args)
        except (wifi.CameraError, ValueError) as e:
            return self.reply(400, {"error": str(e)})
        except OSError as e:
            return self.reply(500, {"error": f"This PC reported: {e}"})
        if isinstance(result, tuple):
            return self.reply(*result)
        self.reply(200, result)

    def get_helper(self, route, query):
        if route == "hello":
            return {"helper": "HuskyLens 2"}
        if route == "origins" and not self.website():
            return {"origins": allowed_origins()}
        if route == "usb":
            return camera("status")
        if route == "wifi":
            if Wifi.camera:
                return Wifi.camera.status()
            return {"connected": False, "mcp": False, "address": load_settings().get("camera", "")}
        if route == "photos":
            return {"photos": local_photos()}
        if route == "packages":
            return {"packages": packages()}
        if route == "job":
            return job
        if route == "blocks":
            return {"blocks": block_ids()}
        if route == "preview":
            return 200, Wifi.get().preview(query.get("clean") == "1"), "image/jpeg"
        if route == "live":
            return live_result(query)
        if route == "sample":
            return sample_info()
        if route == "models":
            return {"models": Wifi.get().models()}
        if route in ("share", "share/qr"):
            share = Wifi.share
            if not share:
                return {"state": "none"} if route == "share" else (404, {"error": "No QR code is open."})
            return share.status() if route == "share" else (200, share.qr(), "image/png")
        return 404, {"error": "Not found"}

    def do_POST(self):
        if not self.allowed():
            return self.refuse(403, "Not allowed")
        url = urlsplit(self.path)
        try:
            length = int(self.headers.get("Content-Length", 0))
        except ValueError:
            return self.refuse(400, "Bad length")
        if not 0 <= length <= MAX_BUNDLE:
            return self.refuse(413, "The model bundle is too large.")
        body = self.rfile.read(length)
        query = {k: v[0] for k, v in parse_qs(url.query).items()}
        self.answer(self.post_helper, url.path.removeprefix("/helper/"), query, body)

    def post_helper(self, route, query, body):
        if route == "origins":
            if self.headers.get("Origin") not in OWN:       # only the helper's own window
                return 403, {"error": "Not allowed"}
            return allow_origin(query.get("origin", ""))
        if route == "wifi":
            return Wifi.connect(query.get("address", ""))
        if route == "photos":
            skip = set() if query.get("again") == "1" else deleted_photos()
            if query.get("via") == "wifi":
                skipped = Wifi.get().pull(PHOTOS, skip)
            else:
                result = camera("pull", PHOTOS, skip)
                if "error" in result:
                    raise ValueError(result["error"])
                skipped = result["skipped"]
            return {"photos": local_photos(), "skipped": skipped}
        if route == "photos/delete":
            request = json.loads(body)
            if not isinstance(request, dict):
                raise ValueError("Bad request.")
            return delete_photos(request.get("photos"), request.get("camera") is True)
        if route == "capture":
            return {"photo": Wifi.get().take_photo(query.get("size", ""), PHOTOS)}
        if route == "live/model":
            if query.get("sample") == "1":
                sample_info()
                return load_classifier(SAMPLE, "Cat and dog sample")
            return load_classifier(io.BytesIO(body), query.get("name", "Project model")[:60])
        if route == "build":
            if query.get("sample") == "1":
                if not sample_info()["installable"]:
                    raise ValueError("The sample has no calibration photos, so it can't be installed on the camera.")
                body = SAMPLE.read_bytes()
            name = package.clean_app_name(query.get("name", ""))
            threshold = float(query.get("threshold", 0.6))
            source = "sample" if query.get("sample") == "1" else query.get("source", "")[:300]
            if not 0.05 <= threshold <= 0.95:
                raise ValueError("The threshold must be between 0.05 and 0.95.")
            with job_lock:
                if job["state"] == "running":
                    return 409, {"error": "Another model is being converted."}
                job.clear()
                job.update(state="running", log=[])
            handle, bundle = tempfile.mkstemp(suffix=".zip", prefix="hs-bundle-")
            with os.fdopen(handle, "wb") as f:
                f.write(body)
            threading.Thread(target=build, args=(bundle, name, threshold, source), daemon=True).start()
            return 202, {"started": True}
        if route == "usb-install":
            result = camera("push", find_package(query.get("package")))
            if "error" in result:
                raise ValueError(result["error"])
            return result
        if route == "share":
            return Wifi.start_share(find_package(query.get("package")))
        if route == "share/stop":
            Wifi.end_share()
            return {"state": "none"}
        if route == "open":
            Wifi.get().open_model(query.get("model", ""))
            return {"opened": True}
        return 404, {"error": "Not found"}

    def log_message(self, fmt, *args):
        print(re.sub(r"\?\S*", "", fmt % args))      # Studio puts project details in the query


if __name__ == "__main__":
    for folder in (PHOTOS, PACKAGES):
        folder.mkdir(parents=True, exist_ok=True)
    print(f"HuskyLens 2 helper: http://localhost:{PORT}/  (files in {DATA})", flush=True)
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
