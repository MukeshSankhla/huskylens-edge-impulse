"""Fake Edge Impulse Studio for local tests. Serves learning block output from a folder.
A training.log in that folder replaces the made-up training output.

    python tests/mock_studio.py <custom_data folder> [port] [empty|other|noblock|late|trained|resize|foreign|training|failed]

The last word sets the project's starting state: no impulse, someone else's impulse, or an account
without our learning block. "late" lists the block only on an object detection block, under a longer
name. "trained" never lists it, but the project has already trained it. "resize" has a 96x96 detection impulse, does not list the
block and accepts it by number (9572). "foreign" is the same but refuses it. "training" is in the middle of
a training, "failed" had one that failed. The key is ei_test.
"""
import json, sys, time, zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

DATA, PORT = Path(sys.argv[1]).resolve(), int(sys.argv[2]) if len(sys.argv) > 2 else 9000
P = "/v1/api/1"
MODE = sys.argv[3] if len(sys.argv) > 3 else "empty"
NAME = "YOLO11n for HuskyLens V2"
db = {"labeling": "single_label", "next": 2, "samples": 0, "testing": 0, "trained": False, "keras": {}, "jobs": {},
      "impulse": {"inputBlocks": [{"id": 90, "type": "image", "imageWidth": 96, "imageHeight": 96}], "dspBlocks": [{"id": 91, "type": "image"}],
                  "learnBlocks": [{"id": 92, "type": "keras-transfer-image", "name": "My classifier", "dsp": [91]}]} if MODE == "other" else None}
if MODE in ("resize", "foreign"):
    db.update(labeling="object_detection", samples=77, keras={"mode": "visual", "visualLayers": [{"type": "fomo_mobilenet_v2_a35"}]},
              impulse={"inputBlocks": [{"id": 1, "type": "image", "imageWidth": 96, "imageHeight": 96, "createdBy": "createImpulse"}], "dspBlocks": [{"id": 2, "type": "image", "input": 1}],
                       "learnBlocks": [{"id": 3, "type": "keras-object-detection", "name": "Object detection", "dsp": [2]}]})
BORN = time.time()
def as_box(row):        # a segmentation label is a class and an outline: give the box around it
    if len(row) == 5: return row
    xs, ys = ([float(v) for v in row[i::2]] for i in (1, 2))
    return [row[0], (min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2, max(xs) - min(xs), max(ys) - min(ys)]
PICTURES = []           # images and YOLO labels from the trained bundle, used as project samples
if (DATA / "huskylens.zip").is_file():
    with zipfile.ZipFile(DATA / "huskylens.zip") as z:
        for n in sorted(z.namelist()):
            if n.startswith("images/train/"):
                boxes = [as_box(l.split()) for l in z.read(n.replace("images", "labels").replace(".jpg", ".txt")).decode().splitlines()]
                PICTURES.append((z.read(n), [{"label": ["red ball", "blue box"][int(b[0])], "x": round((float(b[1]) - float(b[3]) / 2) * 320), "y": round((float(b[2]) - float(b[4]) / 2) * 320),
                                              "width": round(float(b[3]) * 320), "height": round(float(b[4]) * 320)} for b in boxes]))
db.update(features=MODE in ("trained", "training"), config={"channels": "RGB"})
def item(name, param, kind, default, help="", **more):
    return {"name": name, "param": param, "type": kind, "defaultValue": default, "help": help, "readonly": False, "shouldShow": True, "required": True, "showClickToSet": False, **more}
PARAMS = [item(p["name"], p["param"], p["type"], p["value"], p.get("help", ""), **{k: p[k] for k in ("section", "showIf") if k in p},
               **({"selectOptions": [{"value": v["value"], "optionLabel": v["label"]} for v in p["valid"]]} if "valid" in p else {}))
          for p in json.loads((Path(__file__).parents[1] / "learning-block/parameters.json").read_text())["parameters"]]
LABELED = {}
def queue(): return [i for i in (6, 13, 20) if i not in LABELED] if db["samples"] else []
def sample(i, category):
    return {"id": i, "filename": f"huskylens_{i:03d}.jpg.abc", "category": category, "added": "2026-01-01T10:00:00Z", "imageDimensions": {"width": 320, "height": 320},
            "boundingBoxes": LABELED[i] if i in LABELED else PICTURES[i % len(PICTURES)][1] if i % 7 != 6 else []}
if MODE in ("trained", "training", "failed"):
    db.update(trained=MODE == "trained", testing=8, labeling="object_detection", samples=33, keras={"visualLayers": [{"type": "transfer_organization", "organizationModelId": 55 if MODE == "trained" else 9572}]},
              impulse={"inputBlocks": [{"id": 1, "type": "image", "imageWidth": 320, "imageHeight": 320}], "dspBlocks": [{"id": 2, "type": "image"}],
                       "learnBlocks": [{"id": 3, "type": "keras-object-detection", "name": "Object detection", "dsp": [2]}]})

class H(BaseHTTPRequestHandler):
    def out(self, body, status=200):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(status)
        for k, v in {"Content-Length": len(data), "Access-Control-Allow-Origin": "*",
                     "Access-Control-Allow-Headers": "x-api-key, content-type", "Access-Control-Allow-Methods": "GET, POST, DELETE"}.items():
            self.send_header(k, str(v))
        self.end_headers(); self.wfile.write(data)
    def do_OPTIONS(self): self.out({})
    def handle_any(self):
        u = urlsplit(self.path); body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        if self.headers.get("x-api-key") != "ei_test": return self.out({"success": False, "error": "bad key"}, 401)
        files = [f for f in DATA.iterdir() if f.is_file()] if DATA.is_dir() else []
        if u.path == "/v1/api/projects/api-key-info": return self.out({"success": True, "projectId": 1})
        path, post, ok = u.path.removeprefix(P), self.command == "POST", lambda **k: self.out({"success": True, **k})
        learn = [b["id"] for b in (db["impulse"] or {}).get("learnBlocks", [])]
        sent = json.loads(body) if post and body[:1] == b"{" else {}
        if post: print(path, json.dumps(sent)[:400], flush=True)
        if path == "":
            if post: db["labeling"] = sent["labelingMethod"]; return ok()
            one = {"labels": ["red ball", "blue box"], "dataCount": 1}
            return ok(latencyDevices=[{"mcu": "m4", "name": "Cortex-M4F 80MHz", "selected": True}], performance={"gpu": False}, project={"name": "Mock project", "owner": "Test Owner", "labelingMethod": db["labeling"]}, dataSummary=one,
                      dataSummaryPerCategory={"training": one, "testing": one if db["testing"] else {"labels": []}})
        if path == "/raw-data":
            q = parse_qs(u.query); cat = q["category"][0]; at, n = int(q["offset"][0]), int(q["limit"][0]); first = 1000 if cat == "testing" else 0
            found = [sample(first + i, cat) for i in range(db["testing" if cat == "testing" else "samples"])]
            if "labels" in q: found = [f for f in found if any(b["label"] in json.loads(q["labels"][0]) for b in f["boundingBoxes"])]
            return ok(samples=found[at:at + n], totalCount=len(found))
        if path.startswith("/raw-data/") and path.endswith("/image"): return self.out(PICTURES[int(path.split("/")[2]) % len(PICTURES)][0])
        if path.endswith("/bounding-boxes") and post:
            if any(b["label"] == "refuse" for b in sent["boundingBoxes"]): return self.out({"success": False, "error": "Label refused"}, 400)
            LABELED[int(path.split("/")[2])] = sent["boundingBoxes"]; print("BOXES", path, sent["boundingBoxes"], flush=True); return ok()
        if path == "/raw-data/track-objects": return ok(boundingBoxes=[{**b, "x": b["x"] + 4} for b in LABELED.get(sent["sourceSampleId"], [])])
        if path.endswith("/autolabel"): return ok(allLabels=["sports ball"], results=[{"label": "sports ball", "x": 40, "y": 40, "width": 60, "height": 60}, {"label": "sports ball", "x": 200, "y": 200, "width": 60, "height": 60}])
        if self.command == "DELETE" and path.split("/")[2].isdigit(): print("DELETED", path, flush=True); LABELED[int(path.split("/")[2])] = []; return ok()
        if path.startswith("/raw-data/") and path.split("/")[2].isdigit(): return ok(sample=sample(int(path.split("/")[2]), "training"))
        if path.startswith("/dsp/"):
            if path.endswith("/metadata"): return ok(created="2026-01-01T09:00:00Z", generated=True, featureCount=307200, windowCount=db["samples"])
            if "/get-graph/" in path and "featureAx3" not in u.query: return self.out({"success": False, "error": "Parameter 'featureAx3' is not valid"}, 400)
            if "/get-graph/" in path: return ok(totalSampleCount=db["samples"], skipFirstFeatures=2, data=[{"X": {"0": (i * 37 % 100) / 10 - 5 * (i % 2), "1": (i * 53 % 90) / 10}, "y": i % 2, "yLabel": ["red ball", "blue box"][i % 2], "sample": {"id": i, "name": f"huskylens_{i:03d}.jpg", "startMs": 0, "endMs": 0}} for i in range(db["samples"])])
            if post: db["config"].update(sent["config"]); db["features"] = False; return ok()
            return ok(dsp={"id": 2, "name": "Image", "type": "image", "classes": ["red ball", "blue box"], "features": {"generated": db["features"], "count": 307200}, "expectedWindowCount": db["samples"],
                           **({"performance": {"latency": 12, "ram": 4096}} if db["features"] else {})},
                      config=[{"group": "Image", "items": [item("Color depth", "channels", "select", "RGB", "Whether to use grayscale or RGB.", value=db["config"]["channels"], selectOptions=[{"value": "RGB", "selected": True}, {"value": "Grayscale", "selected": False}])]}])
        if path == "/raw-data/count": return ok(count=db["samples" if "training" in u.query else "testing"])
        if path == "/raw-data/label-object-detection-queue/count": return ok(samplesCount=len(queue()))
        if path == "/raw-data/label-object-detection-queue": return ok(samples=[{"id": i} for i in queue()])
        if path == "/transfer-learning-models":
            return ok(transferLearningModels=[{"name": "FOMO"}] + ([] if MODE in ("noblock", "late", "trained", "training", "failed", "resize", "foreign") else [{"name": NAME, "organizationModelId": 77}]))
        if path == "/impulse/blocks": return ok(dspBlocks=[{"type": "raw", "latestImplementationVersion": 1}, {"type": "image", "latestImplementationVersion": 1}])
        if path == "/impulse/get-new-block-id": db["next"] += 1; return ok(blockId=db["next"])
        if path == "/impulse":
            if post:
                ids = [b["id"] for k in ("inputBlocks", "dspBlocks", "learnBlocks") for b in sent[k]]
                if len(set(ids)) != 3 or sent["learnBlocks"][0]["dsp"] != [ids[1]] or sent["dspBlocks"][0]["input"] != ids[0]: return self.out({"success": False, "error": "bad impulse"})
                db.update(impulse=sent, trained=False); return ok(id=1)
            return ok(**({"impulse": db["impulse"]} if db["impulse"] else {}))
        if path in [f"/training/keras/{i}" for i in learn]:
            if post:
                wanted = sent.get("visualLayers", [{}])[0].get("organizationModelId")
                if wanted and wanted != 77 and (MODE, wanted) != ("resize", 9572): return self.out({"success": False, "error": "No access to this block"})
                db["keras"] = {**db["keras"], **sent}; return ok()
            return ok(trainTestSplit=db["keras"].get("trainTestSplit", 0.2), profileInt8=db["keras"].get("profileInt8", True), customParameters=db["keras"].get("customParameters"), dependencies={"classes": ["red ball", "blue box"]}, visualLayers=db["keras"].get("visualLayers", [{"type": "fomo_mobilenet_v2_a35"}]), transferLearningModels=[{"name": "Other model", "organizationModelId": 5}] + ([{"name": NAME, "organizationModelId": 55, "customParameters": PARAMS}] if MODE == "trained" else []) + ([{"name": f"{NAME} (Personal)", "organizationModelId": 77}] if MODE == "late" else []))
        if path.endswith("/metadata") and path.startswith("/training/keras/"):
            if not db["trained"]: return self.out({"success": False, "error": "No trained model"})
            def result(kind, shift): return {"type": kind, "loss": 0, "confusionMatrix": [], "report": {}, "visualization": "none", "isSupportedOnMcu": True,
                "onDevicePerformance": [{"mcu": "m4", "name": "Cortex-M4F 80MHz", "isDefault": True, "latency": 8123.4 * shift, "hasPerformance": True, "tflite": {}, "eon": {"ramRequired": int(1.4e6 * shift), "romRequired": int(2.7e6 * shift)}}],
                "additionalMetrics": [{"name": n, "value": f"{v / shift ** .02:.2f}", "fullPrecisionValue": v / shift ** .02} for n, v in (("mAP", .84), ("mAP@[IoU=50]", .98), ("mAP@[IoU=75]", .91), ("Recall@[max_detections=10]", .88))]}
            return ok(created="2026-01-01T10:09:00Z", recommendedModelType="int8", modelValidationMetrics=[result("int8", 1), result("float32", 3)], trainingMetrics=[], mode="object-detection")
        if path == "/jobs/all":
            live = [{"id": k, "key": "keras-3", "categoryKey": "learn-train", "created": "2026-02-01T10:00:00Z"} for k, (t, tr, _) in db["jobs"].items() if tr and time.time() - t <= 9]
            jobs = [{"id": 900, "key": "keras-3", "category": "Training model", "categoryKey": "learn-train", "created": "2026-01-01T10:00:00Z", "finished": "2026-01-01T10:09:00Z", "finishedSuccessful": MODE != "failed"}] if db["trained"] or MODE == "failed" else []
            if MODE == "training": jobs = [{"id": 901, "key": "keras-3", "category": "Training model", "categoryKey": "learn-train", "created": "2026-01-02T10:00:00Z"}]
            return ok(jobs=[{"id": 899, "key": "dsp-2", "category": "Generating features", "categoryKey": "dsp", "created": "2026-01-03T10:00:00Z", "finished": "2026-01-03T10:01:00Z"}] + jobs + live)
        if path in ("/jobs/900/stdout", "/jobs/901/stdout"):
            step = min(50, int((time.time() - BORN) * 2) + 1)
            row = lambda i, part: f"\x1b[K      {i}/50         0G      {2 / i ** .4:.4g}      {3 / i ** .6:.4g}      {1.5 / i ** .2:.4g}         22        320: {part}"
            lines = [row(i, "33% 1/3") + "\r" + row(i, "100% 3/3 1.2it/s") + "\n\x1b[K                 Class     Images  Instances      Box(P          R      mAP50  mAP50-95): 100% 2/2\n                   all         30         40      "
                     + "      ".join(f"{t * (1 - 1 / (i + .5) ** .7):.3f}" for t in (.96, .93, .98, .85)) + "\n" for i in range(1, (step if "901" in path else 50) + 1)]
            if "900" in path: lines += ["\x1b[K                 Class     Images  Instances      Box(P          R      mAP50  mAP50-95): 100% 2/2\n", "                   all         30         40      0.957      0.925      0.981      0.844\n",
                                        "              red ball         20         20      0.947          1      0.995      0.871\n", "              blue box         20         20      0.967       0.85      0.967      0.817\n", "Speed: 0.1ms preprocess\n", "Done. Open the HuskyLens extension to install this model.\n"]
            if (DATA / "training.log").is_file(): lines = (DATA / "training.log").read_text(encoding="utf-8").splitlines(keepends=True)[-1000:]
            return ok(stdout=[{"created": f"2026-01-01T10:{i // 60:02d}:{i % 60:02d}Z", "data": l} for i, l in enumerate(lines)][::-1], totalCount=len(lines))
        if path == "/jobs/generate-features" or path in [f"/jobs/train/keras/{i}" for i in learn]:
            job = len(db["jobs"]) + 1; db["jobs"][job] = (time.time(), "train" in path, sent.get("customParameters")); return ok(id=job)
        if path.startswith("/jobs/"):
            job = int(path.split("/")[2]); start, training, params = db["jobs"][job]; age = time.time() - start
            if path.endswith("/stdout"):
                return ok(stdout=[{"created": "2026", "data": f"\x1b[K      {min(int(age * 5) + 1, 50)}/{(params or {}).get('epochs', 50)}         0G      1.2      0.9\n"}] if training else [{"created": "2026", "data": "Creating features\nStill running...\n"}])
            done = age > (9 if training else 2)
            if done and training: db["trained"] = True
            if done and not training: db["features"] = True
            return ok(job={"id": job, **({"finished": "now", "finishedSuccessful": True} if done else {})})
        if path.startswith("/learn-data/"):
            if int(path.split("/")[2]) not in learn: return self.out({"success": False, "error": "wrong block"})
            if path.endswith("/list"): return ok(files=[{"path": f.name, "mimeType": "x", "size": f.stat().st_size} for f in files] if db["trained"] else [])
            return self.out(next(f for f in files if f.name == parse_qs(u.query)["path"][0]).read_bytes())
        if u.path in ("/api/split/files", "/api/training/files", "/api/testing/files"):
            print("upload", u.path, flush=True)
            db["testing" if "testing" in u.path or ("split" in u.path and (db["samples"] + db["testing"]) % 5 == 4) else "samples"] += 1; return ok(files=[{"success": b"filename=" in body}])
        self.out({"success": False, "error": "no such path"}, 404)
    do_GET = do_POST = do_DELETE = handle_any

ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()
