"""Edge Impulse custom learning block: YOLO11n object detection for HuskyLens V2.

Writes two things:
  <out-directory>/model.onnx          used by Edge Impulse for testing
  <custom-data>/huskylens.zip         original ONNX + calibration images, which the
  <custom-data>/manifest.json         HuskyLens extension turns into an installer
"""
import argparse
import json
import os
import random
import shutil
import tempfile
import zipfile
from pathlib import Path

import numpy as np
from PIL import Image

SIZES = (224, 320, 640)          # the only sizes HuskyLens V2 accepts
CALIBRATION_PER_CLASS = 10       # same quota as DFRobot's package generator
MAX_CALIBRATION = 500
NO_AUGMENTATION = dict.fromkeys(("hsv_h", "hsv_s", "hsv_v", "degrees", "translate", "scale", "shear", "perspective",
                                 "flipud", "fliplr", "mosaic", "mixup", "cutmix", "copy_paste", "erasing"), 0.0)


def switch(text):
    """Studio can pass a switch as true/false or 1/0."""
    if text.lower() in ("true", "1", "yes", "on"):
        return True
    if text.lower() in ("false", "0", "no", "off", ""):
        return False
    raise argparse.ArgumentTypeError(f"expected true or false, not {text}")


def parse_args():
    p = argparse.ArgumentParser()
    p.add_argument("--info-file")
    p.add_argument("--data-directory", required=True)
    p.add_argument("--out-directory", required=True)
    p.add_argument("--epochs", type=int, default=50)
    p.add_argument("--batch-size", type=int, default=16)
    p.add_argument("--auto-learning-rate", type=switch, nargs="?", const=True, default=True)
    p.add_argument("--learning-rate", type=float, default=0.001)
    p.add_argument("--data-augmentation", type=switch, nargs="?", const=True, default=True)
    p.add_argument("--patience", type=int, default=100)
    p.add_argument("--freeze", type=int, default=0)
    p.add_argument("--custom-data", default="/home/custom_data")
    p.add_argument("--weights", default=str(Path(__file__).with_name("yolo11n.pt")))
    args, unknown = p.parse_known_args()
    if unknown:
        print("Ignoring extra arguments:", unknown)
    return args


def load_split(data_dir, name):
    x = np.load(data_dir / f"X_split_{name}.npy", mmap_mode="r")
    y = json.loads((data_dir / f"Y_split_{name}.npy").read_text())   # JSON despite the extension
    if len(x) != len(y):
        raise SystemExit(f"{name}: {len(x)} images but {len(y)} label entries")
    return x, y


def yolo_lines(boxes, size):
    lines = []
    for b in boxes:
        x0, y0 = max(0, b["x"]), max(0, b["y"])
        x1, y1 = min(size, b["x"] + b["w"]), min(size, b["y"] + b["h"])
        if x1 <= x0 or y1 <= y0:
            continue
        # Edge Impulse class numbers start at 1, YOLO's at 0
        lines.append(f"{b['label'] - 1} {(x0 + x1) / 2 / size:.6f} {(y0 + y1) / 2 / size:.6f} "
                     f"{(x1 - x0) / size:.6f} {(y1 - y0) / size:.6f}")
    return lines


def write_split(x, y, root, split, size):
    images, labels = root / "images" / split, root / "labels" / split
    images.mkdir(parents=True)
    labels.mkdir(parents=True)
    classes = {}
    for i in range(len(x)):
        pixels = np.clip(np.rint(np.asarray(x[i], dtype=np.float32) * 255), 0, 255).astype(np.uint8)
        Image.fromarray(pixels).save(images / f"{i:05d}.jpg", quality=95)
        lines = yolo_lines(y[i]["boundingBoxes"], size)
        (labels / f"{i:05d}.txt").write_text("\n".join(lines))
        classes[f"{i:05d}"] = {int(line.split()[0]) for line in lines}
    return classes


def pick_calibration(classes_by_image, n_classes):
    """Chooses images until every class has its quota, like DFRobot's tool."""
    quota = max(1, min(CALIBRATION_PER_CLASS, MAX_CALIBRATION // n_classes))
    counts, chosen = dict.fromkeys(range(n_classes), 0), []
    stems = sorted(classes_by_image)
    random.Random(0).shuffle(stems)
    for stem in stems:
        found = classes_by_image[stem]
        if any(counts[c] < quota for c in found):
            chosen.append(stem)
            for c in found:
                counts[c] += 1
    return chosen, [c for c, n in counts.items() if n == 0]


def main():
    args = parse_args()
    data_dir, out_dir, custom = Path(args.data_directory), Path(args.out_directory), Path(args.custom_data)

    x_train, y_train = load_split(data_dir, "train")
    x_val, y_val = load_split(data_dir, "test")
    height, width, channels = x_train.shape[1:]
    if height != width or width not in SIZES:
        raise SystemExit(f"Images are {width}x{height}, but HuskyLens V2 needs 224x224, 320x320 or 640x640. "
                         "Change the image size in Create impulse.")
    if channels != 3:
        raise SystemExit("HuskyLens V2 needs colour images. Set the colour depth to RGB in the Image block.")

    names = []
    if args.info_file and os.path.exists(args.info_file):
        names = list(json.loads(Path(args.info_file).read_text()).get("classes") or [])
    highest = max((b["label"] for s in (*y_train, *y_val) for b in s["boundingBoxes"]), default=0)
    if highest == 0:
        raise SystemExit("No bounding boxes found. Label your images in the Labeling queue first.")
    names += [f"class{i + 1}" for i in range(len(names), highest)]

    # Heavy import, so do it only once the data is known to be usable
    from ultralytics import YOLO
    import torch

    work = Path(tempfile.mkdtemp(prefix="hs-yolo-"))
    dataset = work / "dataset"
    classes = write_split(x_train, y_train, dataset, "train", width)
    if len(x_val):
        write_split(x_val, y_val, dataset, "val", width)
    config = {"path": str(dataset), "train": "images/train",
              "val": "images/val" if len(x_val) else "images/train", "names": dict(enumerate(names))}
    (dataset / "data.yaml").write_text(json.dumps(config))           # JSON is valid YAML
    calibration, missing = pick_calibration(classes, len(names))
    if missing:
        raise SystemExit("No training image contains: " + ", ".join(names[c] for c in missing))

    gpu = torch.cuda.is_available()
    print(f"Training YOLO11n on {len(x_train)} images, {len(names)} classes, {width}x{width}, "
          f"{'GPU' if gpu else 'CPU'}")
    options = {} if args.auto_learning_rate else {"optimizer": "AdamW", "lr0": args.learning_rate}
    if not args.data_augmentation:
        options.update(NO_AUGMENTATION)
    model = YOLO(args.weights)
    model.train(data=str(dataset / "data.yaml"), imgsz=width, epochs=args.epochs, batch=args.batch_size,
                device=0 if gpu else "cpu", workers=0, amp=False, plots=False,
                patience=args.patience, freeze=args.freeze or None, **options, project=str(work), name="train", exist_ok=True)
    best = YOLO(work / "train" / "weights" / "best.pt")
    metrics = best.val(data=str(dataset / "data.yaml"), imgsz=width, workers=0, plots=False,
                       device=0 if gpu else "cpu", project=str(work), name="val", exist_ok=True)
    onnx_path = Path(best.export(format="onnx", imgsz=width, device="cpu"))

    out_dir.mkdir(parents=True, exist_ok=True)
    shutil.copy2(onnx_path, out_dir / "model.onnx")

    custom.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(custom / "huskylens.zip", "w", zipfile.ZIP_DEFLATED) as z:
        z.write(onnx_path, "best.onnx")
        z.writestr("data.yaml", json.dumps({"train": "images/train", "names": dict(enumerate(names))}))
        for stem in calibration:
            z.write(dataset / "images" / "train" / f"{stem}.jpg", f"images/train/{stem}.jpg")
            z.write(dataset / "labels" / "train" / f"{stem}.txt", f"labels/train/{stem}.txt")
    (custom / "manifest.json").write_text(json.dumps({
        "version": 1, "kind": "huskylens-v2", "model": "YOLO11n", "task": "detect", "size": width,
        "classes": names, "map50": round(float(metrics.box.map50), 4), "file": "huskylens.zip"}))
    shutil.rmtree(work, ignore_errors=True)
    print("Done. Open the HuskyLens extension to install this model.")


if __name__ == "__main__":
    main()
