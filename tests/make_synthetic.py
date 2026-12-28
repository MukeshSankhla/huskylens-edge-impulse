"""Makes a small fake dataset in the exact format Edge Impulse gives a learning block."""
import json, sys
from pathlib import Path
import numpy as np
from PIL import Image, ImageDraw

out, size = Path(sys.argv[1]), int(sys.argv[2]) if len(sys.argv) > 2 else 320
out.mkdir(parents=True, exist_ok=True)
rng = np.random.default_rng(0)

def sample(i):
    im = Image.fromarray(rng.integers(90, 170, (size, size, 3), dtype=np.uint8))
    d, boxes = ImageDraw.Draw(im), []
    for label in ([1], [2], [1, 2])[i % 3]:
        w = int(rng.integers(size // 6, size // 3)); x, y = (int(v) for v in rng.integers(0, size - w, 2))
        if label == 1: d.ellipse([x, y, x + w, y + w], fill=(220, 30, 30))
        else: d.rectangle([x, y, x + w, y + w], fill=(30, 60, 220))
        boxes.append(dict(label=label, x=x, y=y, w=w, h=w))
    return np.asarray(im, np.float32) / 255, dict(sampleId=i, boundingBoxes=boxes)

for name, n in (("train", 120), ("test", 30)):
    xs, ys = zip(*(sample(i) for i in range(n)))
    np.save(out / f"X_split_{name}.npy", np.stack(xs))
    (out / f"Y_split_{name}.npy").write_text(json.dumps(ys))
(out / "train_input.json").write_text(json.dumps({"classes": ["red ball", "blue box"], "mode": "object-detection"}))
