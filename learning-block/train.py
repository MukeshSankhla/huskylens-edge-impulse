"""Edge Impulse custom learning block: YOLO11n for HuskyLens V2.

Detection learns from your boxes. Segmentation first traces each object inside its box (Edge Impulse has no outlines).

Writes two things:
  <out-directory>/model.onnx          used by Edge Impulse for testing
  <custom-data>/huskylens.zip         original ONNX + calibration images, which the
  <custom-data>/manifest.json         HuskyLens extension turns into an installer
  <custom-data>/outlines.jpg          segmentation only: some of the traced outlines, to check them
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

HERE = Path(__file__).parent
SIZES = (224, 320, 640)          # the only sizes HuskyLens V2 accepts
CALIBRATION_PER_CLASS = 10       # same quota as DFRobot's package generator
MAX_CALIBRATION = 500
PREVIEW_IMAGES, PREVIEW_COLUMNS, PREVIEW_SIZE = 12, 4, 240
COLOURS = ((230, 25, 75), (60, 180, 75), (255, 225, 25), (67, 99, 216), (245, 130, 49), (145, 30, 180), (66, 212, 244), (240, 50, 230))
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
    p.add_argument("--task", choices=("detect", "segment"), default="detect")
    p.add_argument("--epochs", type=int, default=50)
    p.add_argument("--batch-size", type=int, default=16)
    p.add_argument("--auto-learning-rate", type=switch, nargs="?", const=True, default=True)
    p.add_argument("--learning-rate", type=float, default=0.001)
    p.add_argument("--data-augmentation", type=switch, nargs="?", const=True, default=True)
    p.add_argument("--patience", type=int, default=100)
    p.add_argument("--freeze", type=int, default=0)
    p.add_argument("--custom-data", default="/home/custom_data")
    p.add_argument("--weights", help="default: yolo11n.pt or yolo11n-seg.pt next to this file")
    p.add_argument("--sam-weights", default=str(HERE / "mobile_sam.pt"))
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


def trace(mask, box, size):
    """The outline of the largest part of a mask inside its box, in pixels. The box itself if there is no usable mask."""
    import cv2
    x0, y0, x1, y1 = box
    inside = np.zeros((size, size), np.uint8)
    window = slice(int(y0), int(np.ceil(y1))), slice(int(x0), int(np.ceil(x1)))
    inside[window] = mask[window]
    contours, _ = cv2.findContours(inside, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
    best = max(contours, key=cv2.contourArea, default=None)
    if best is None or cv2.contourArea(best) < 0.1 * (x1 - x0) * (y1 - y0):
        return np.array([[x0, y0], [x1, y0], [x1, y1], [x0, y1]], np.float32), False
    # OpenCV gives the centres of the edge pixels, so half a pixel is added
    return np.clip(cv2.approxPolyDP(best, 0.5, True)[:, 0] + 0.5, 0, size).astype(np.float32), True


def boxes_to_outlines(dataset, split, size, sam, device):
    """Replaces the boxes in the label files with outlines made by MobileSAM."""
    files = sorted((dataset / "labels" / split).glob("*.txt"))
    traced = total = 0
    for i, file in enumerate(files):
        rows = [[float(v) for v in line.split()] for line in file.read_text().splitlines()]
        if rows:
            boxes = [[(cx - w / 2) * size, (cy - h / 2) * size, (cx + w / 2) * size, (cy + h / 2) * size] for _, cx, cy, w, h in rows]
            # conf=0 keeps one mask for every box, in the same order
            result = sam.predict(str(dataset / "images" / split / f"{file.stem}.jpg"), bboxes=boxes, conf=0.0, device=device, verbose=False, save=False)[0]
            masks = result.masks.data.cpu().numpy() > 0 if result.masks is not None else []
            if len(masks) != len(boxes):
                masks = [np.zeros((size, size), bool)] * len(boxes)
            lines = []
            for row, box, mask in zip(rows, boxes, masks):
                points, ok = trace(mask, box, size)
                traced, total = traced + ok, total + 1
                lines.append(f"{int(row[0])} " + " ".join(f"{v / size:.6f}" for v in points.flatten()))
            file.write_text("\n".join(lines))
        if (i + 1) % 10 == 0 or i + 1 == len(files):
            print(f"Tracing outlines ({split}): {i + 1} of {len(files)} images")
    print(f"{traced} of {total} objects traced. The others keep their box as the outline." if traced < total else f"All {total} objects traced.")


def draw_outlines(dataset, stems, target):
    """A sheet of training images with their outlines, so people can check them."""
    from PIL import ImageDraw
    tile = PREVIEW_SIZE
    sheet = Image.new("RGB", (tile * min(PREVIEW_COLUMNS, len(stems)), tile * -(-len(stems) // PREVIEW_COLUMNS)))
    for i, stem in enumerate(stems):
        image = Image.open(dataset / "images" / "train" / f"{stem}.jpg").resize((tile, tile))
        draw = ImageDraw.Draw(image, "RGBA")
        for line in (dataset / "labels" / "train" / f"{stem}.txt").read_text().splitlines():
            label, *values = line.split()
            points = [(float(x) * tile, float(y) * tile) for x, y in zip(values[::2], values[1::2])]
            colour = COLOURS[int(label) % len(COLOURS)]
            draw.polygon(points, fill=(*colour, 70))
            draw.line([*points, points[0]], fill=(255, 255, 255), width=4)      # so the colour shows on any object
            draw.line([*points, points[0]], fill=colour, width=2)
        sheet.paste(image, (i % PREVIEW_COLUMNS * tile, i // PREVIEW_COLUMNS * tile))
    sheet.save(target, quality=85)


def save_boxes_only(source, target, n_classes):
    """Edge Impulse tests boxes, so its copy of a segmentation model gives only those."""
    import onnx
    import onnxslim
    from onnx import TensorProto, helper
    model = onnx.load(source)
    graph = model.graph
    output = next(o for o in graph.output if o.name == "output0")
    batch, _, places = (d.dim_value for d in output.type.tensor_type.shape.dim)
    for node in graph.node:
        node.output[:] = ["with_masks" if name == "output0" else name for name in node.output]
    for name, value in (("cut_from", 0), ("cut_to", 4 + n_classes), ("cut_axis", 1)):
        graph.initializer.append(helper.make_tensor(name, TensorProto.INT64, [1], [value]))
    graph.node.append(helper.make_node("Slice", ["with_masks", "cut_from", "cut_to", "cut_axis"], ["output0"], name="boxes_only"))
    del graph.output[:]
    graph.output.append(helper.make_tensor_value_info("output0", TensorProto.FLOAT, [batch, 4 + n_classes, places]))
    del graph.value_info[:]
    model = onnxslim.slim(model)            # removes the mask part, which nothing uses now
    onnx.checker.check_model(model, full_check=True)
    onnx.save(model, target)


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
    segment = args.task == "segment"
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
    from ultralytics import SAM, YOLO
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
    if segment:
        sam = SAM(args.sam_weights)
        for split in ("train", "val")[:2 if len(x_val) else 1]:
            boxes_to_outlines(dataset, split, width, sam, 0 if gpu else "cpu")
        del sam
    print(f"Training YOLO11n {'segmentation' if segment else 'detection'} on {len(x_train)} images, {len(names)} classes, {width}x{width}, "
          f"{'GPU' if gpu else 'CPU'}")
    options = {} if args.auto_learning_rate else {"optimizer": "AdamW", "lr0": args.learning_rate}
    if not args.data_augmentation:
        options.update(NO_AUGMENTATION)
    model = YOLO(args.weights or str(HERE / ("yolo11n-seg.pt" if segment else "yolo11n.pt")))
    model.train(data=str(dataset / "data.yaml"), imgsz=width, epochs=args.epochs, batch=args.batch_size,
                device=0 if gpu else "cpu", workers=0, amp=False, plots=False,
                patience=args.patience, freeze=args.freeze or None, **options, project=str(work), name="train", exist_ok=True)
    best = YOLO(work / "train" / "weights" / "best.pt")
    metrics = best.val(data=str(dataset / "data.yaml"), imgsz=width, workers=0, plots=False,
                       device=0 if gpu else "cpu", project=str(work), name="val", exist_ok=True)
    onnx_path = Path(best.export(format="onnx", imgsz=width, device="cpu"))

    out_dir.mkdir(parents=True, exist_ok=True)
    if segment:
        save_boxes_only(onnx_path, out_dir / "model.onnx", len(names))
    else:
        shutil.copy2(onnx_path, out_dir / "model.onnx")

    custom.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(custom / "huskylens.zip", "w", zipfile.ZIP_DEFLATED) as z:
        z.write(onnx_path, "best.onnx")
        z.writestr("data.yaml", json.dumps({"train": "images/train", "names": dict(enumerate(names))}))
        for stem in calibration:
            z.write(dataset / "images" / "train" / f"{stem}.jpg", f"images/train/{stem}.jpg")
            z.write(dataset / "labels" / "train" / f"{stem}.txt", f"labels/train/{stem}.txt")
    extra = {}
    if segment:
        with_objects = [stem for stem in sorted(classes) if classes[stem]]
        draw_outlines(dataset, with_objects[::-(-len(with_objects) // PREVIEW_IMAGES)], custom / "outlines.jpg")
        extra = {"mask_map50": round(float(metrics.seg.map50), 4), "outlines": "outlines.jpg"}
    (custom / "manifest.json").write_text(json.dumps({
        "version": 1, "kind": "huskylens-v2", "model": "YOLO11n", "task": args.task, "size": width,
        "classes": names, "map50": round(float(metrics.box.map50), 4), "file": "huskylens.zip", **extra}))
    shutil.rmtree(work, ignore_errors=True)
    print("Done. Open the HuskyLens extension to install this model.")


if __name__ == "__main__":
    main()
