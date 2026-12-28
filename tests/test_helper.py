"""Checks the helper against the mock camera. Uses its own port and a temporary folder.

    python tests/test_helper.py
"""
import json, os, socket, subprocess, sys, tempfile, time, urllib.error, urllib.request
from pathlib import Path
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "helper"))
os.environ.update(HS_ALLOW_LOOPBACK="1", HS_CAMERA_PORTS="3900,3980")
import wifi

def call(path, method="GET", headers=None, body=None):
    q = urllib.request.Request("http://127.0.0.1:8099" + path, method=method, data=body, headers={"X-HuskyLens": "1"} if headers is None else headers)
    try: r = urllib.request.urlopen(q, timeout=30)
    except urllib.error.HTTPError as e: r = e
    data = r.read()
    return r.status, json.loads(data) if "json" in r.headers.get("Content-Type", "") else data

def check(name, ok, detail=""):
    print("ok  " if ok else "FAIL", name, "" if ok else detail)
    if not ok: check.failed += 1
check.failed = 0

for text, want in {"http://192.168.1.34:3000/sse": "192.168.1.34", "http://192.168.1.34.3000/sse": "192.168.1.34", " 10.0.0.5 ": "10.0.0.5",
                   "8.8.8.8": None, "evil.com": None, "169.254.169.254": None, "": None, "999.1.1.1": None}.items():
    try: got = wifi.parse_address(text)
    except wifi.CameraError: got = None
    check(f"address {text!r}", got == want, got)

with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
    env = {**os.environ, "HS_DATA": tmp, "PORT": "8099"}
    procs = [subprocess.Popen([sys.executable, str(ROOT / p)], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) for p in ("tests/mock_camera.py", "helper/server.py")]
    try:
        for port in (3900, 3980, 8099):
            for _ in range(100):
                with socket.socket() as s:
                    if s.connect_ex(("127.0.0.1", port)) == 0: break
                time.sleep(.1)
        check("no header is refused", call("/helper/wifi", headers={})[0] == 403)
        check("foreign host is refused", call("/helper/wifi", headers={"Host": "evil.com", "X-HuskyLens": "1"})[0] == 403)
        site = "https://app.example.com"
        web = lambda path, method="GET", origin=site, **h: call(path, method, headers={"X-HuskyLens": "1", "Origin": origin, **h})[0]
        check("unknown website is refused", web("/helper/hello") == 403 and web("/helper/wifi", "OPTIONS") == 403)
        check("website can't allow itself", web(f"/helper/origins?origin={site}", "POST") == 403)
        check("origin list needs the helper's window", call(f"/helper/origins?origin={site}", "POST")[0] == 403)
        check("bad website refused", web("/helper/origins?origin=http://evil.com", "POST", "http://localhost:8099") == 400)
        check("user allows a website", web(f"/helper/origins?origin={site}", "POST", "http://localhost:8099") == 200)
        check("allowed website works", web("/helper/hello") == 200 and web("/helper/wifi", "OPTIONS") == 204)
        check("others stay out", web("/helper/hello", origin="https://app.example.com.evil.com") == 403)
        check("allowed website can't allow others", web("/helper/origins?origin=https://b.example.com", "POST") == 403)
        check("website still needs the header", call("/helper/hello", headers={"Origin": site})[0] == 403)
        check("page is served", b"<html" in call("/", headers={})[1])
        check("path traversal", call("/helper/photos/..%2Fsettings.json")[0] == 404)
        check("capture before connecting", call("/helper/capture?size=1280x720", "POST")[0] == 400)
        check("public address refused", call("/helper/wifi?address=8.8.8.8", "POST")[0] == 400)
        s, b = call("/helper/wifi?address=127.0.0.1", "POST"); check("connect", s == 200 and b["photos"] == 3 and b["mcp"], b)
        s, b = call("/helper/wifi"); check("status", b["connected"] and b["address"] == "127.0.0.1", b)
        s, b = call("/helper/photos?via=wifi", "POST"); check("copy photos", len(b.get("photos", [])) == 3, b)
        remove = lambda names, **k: call("/helper/photos/delete", "POST", body=json.dumps({"photos": names, **k}).encode())
        first, *rest = b["photos"]
        s, b = remove([first]); check("delete a photo", s == 200 and b["photos"] == rest and not (Path(tmp) / "photos" / first).exists(), b)
        for bad in ([], [first], ["../settings.json"], [rest[0], "x.jpg"], "x", [1]): check(f"delete refuses {bad}", remove(bad)[0] == 400)
        check("bad deletes changed nothing", call("/helper/photos")[1]["photos"] == rest)
        s, b = call("/helper/photos?via=wifi", "POST"); check("deleted photo stays away", b["photos"] == rest and b["skipped"] == 1, b)
        s, b = call("/helper/photos?via=wifi&again=1", "POST"); check("deleted photo can come back", len(b["photos"]) == 3 and b["skipped"] == 0, b)
        t = time.time(); s, b = call("/helper/capture?size=1920x1080", "POST"); check("capture", s == 200, b)
        photo = call("/helper/photos/" + b.get("photo", "x"))[1]; check("photo is a JPEG", photo[:2] == b"\xff\xd8")
        check("bad size", call("/helper/capture?size=1x1", "POST")[0] == 400)
        time.sleep(2.5); check("preview, after keep-alives", call("/helper/preview")[1][:2] == b"\xff\xd8")
        check("models", call("/helper/models")[1] == {"models": ["Ruler"]})
        check("open model", call("/helper/open?model=Ruler", "POST")[0] == 200)
        check("clean preview leaves the model", call("/helper/preview?clean=1")[1][:2] == b"\xff\xd8")
        before = call("/helper/wifi")[1]["photos"]
        check("live without a model", call("/helper/live")[0] == 400)
        check("sample info", call("/helper/sample")[1]["classes"] == ["cat", "dog"])
        s, b = call("/helper/live/model?sample=1", "POST"); check("load sample", b.get("classes") == ["cat", "dog"] and b["size"] == 320, b)
        s, b = call("/helper/live?threshold=0.5"); check("live result", s == 200 and isinstance(b["boxes"], list) and b["ms"] > 0 and b["image"][:4] == "/9j/", b)
        check("live saves nothing on the camera", call("/helper/wifi")[1]["photos"] == before)
        check("live refuses junk", call("/helper/live/model?name=x", "POST", body=b"PK junk")[0] == 400)
        check("live survives junk", call("/helper/live")[0] == 200)
        check("bad threshold", call("/helper/live?threshold=abc")[0] == 400)
        check("open unknown model", call("/helper/open?model=Nope", "POST")[0] == 400)
        check("unknown package", call("/helper/share?package=..%2Fsettings.json", "POST")[0] == 400)
        pkg = Path(tmp) / "packages" / "Test-YOLO11n-det-320.abcd.zip"; pkg.write_bytes(os.urandom(300000))
        s, b = call(f"/helper/share?package={pkg.name}", "POST"); check("share", b.get("state") == "waiting", b)
        import cv2, numpy as np
        url = cv2.QRCodeDetector().detectAndDecode(cv2.imdecode(np.frombuffer(call("/helper/share/qr")[1], np.uint8), 1))[0]
        check("QR code reads back", url.startswith("http://127.0.0.1:") and url.endswith(pkg.name), url)
        try: urllib.request.urlopen(url.rsplit("/", 2)[0] + "/x/" + pkg.name); check("wrong link refused", False)
        except urllib.error.HTTPError as e: check("wrong link refused", e.code == 404)
        check("package downloads whole", urllib.request.urlopen(url).read() == pkg.read_bytes())
        time.sleep(.2); check("download noticed", call("/helper/share")[1]["state"] == "downloaded")
        call("/helper/share/stop", "POST")
        try: urllib.request.urlopen(url, timeout=3); check("link closed", False)
        except OSError: check("link closed", True)
        procs[0].kill(); procs[0].wait()
        s, b = call("/helper/capture?size=640x480", "POST"); check("camera gone gives a clear message", s == 400 and "Can't reach" in b["error"], b)
        s, b = call("/helper/wifi"); check("camera gone shows in status", not b["connected"] and not b["mcp"], b)
        procs[0] = subprocess.Popen([sys.executable, str(ROOT / "tests/mock_camera.py"), "nomcp"], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL); time.sleep(1.5)
        s, b = call("/helper/wifi?address=127.0.0.1", "POST"); check("photos work without MCP Service", b.get("connected") and not b["mcp"], b)
    finally:
        for p in procs: p.kill(); p.wait()
print("FAILED" if check.failed else "ALL PASSED"); sys.exit(bool(check.failed))
