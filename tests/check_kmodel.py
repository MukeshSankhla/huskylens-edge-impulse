"""Runs a packaged model in the K230 simulator against labelled test images."""
import json, os, sys, tempfile, zipfile
from pathlib import Path
import numpy as np
sys.path.insert(0, str(Path(__file__).parents[1] / "helper" / "vendor" / "onnx2kmodel"))
import convertor  # noqa: F401  sets up nncase
os.add_dll_directory(os.environ["NNCASE_PLUGIN_PATH"])
import nncase

package, data, count = sys.argv[1], Path(sys.argv[2]), int(sys.argv[3])
with zipfile.ZipFile(package) as z:
    print("\n".join(f"  {i.filename}  {i.file_size}" for i in z.infolist()))
    kmodel = z.read(next(n for n in z.namelist() if n.endswith(".kmodel")))
    names = json.loads(z.read("conf.json"))["conf"]["model_attach"]["classes"]["en"]
sim = nncase.Simulator(); sim.load_model(kmodel)
x = np.load(data / "X_split_test.npy", mmap_mode="r"); y = json.loads((data / "Y_split_test.npy").read_text())
hit = total = 0
for i in range(count):
    pixels = np.rint(x[i] * 255).astype(np.uint8).transpose(2, 0, 1)[None]
    sim.set_input_tensor(0, nncase.RuntimeTensor.from_numpy(np.ascontiguousarray(pixels))); sim.run()
    out = sim.get_output_tensor(0).to_numpy()[0]          # 4 box values + one score per class
    for b in y[i]["boundingBoxes"]:
        total += 1; scores = out[4 + b["label"] - 1]; k = int(scores.argmax()); cx, cy, w, h = out[:4, k]
        ax, ay = max(cx - w/2, b["x"]), max(cy - h/2, b["y"]); bx, by = min(cx + w/2, b["x"]+b["w"]), min(cy + h/2, b["y"]+b["h"])
        inter = max(0, bx-ax) * max(0, by-ay); iou = inter / (w*h + b["w"]*b["h"] - inter)
        hit += scores[k] >= 0.6 and iou >= 0.5
        print(f"image {i}: {names[b['label']-1]:9} score {scores[k]:.2f}  overlap {iou:.2f}")
print(f"{hit}/{total} found at the 0.6 threshold")
