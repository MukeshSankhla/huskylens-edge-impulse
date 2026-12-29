"""Runs a trained YOLO11 model on this PC, on live pictures from the camera. No installation on the camera needed.

A model bundle is the huskylens.zip from the learning block, or helper/sample.zip (cat and dog).
"""
import json
import threading
import time
import zipfile

import cv2
import numpy as np

MASK_VALUES = 32          # a segmentation model adds these to every box, to build its outline from
MAX_MODEL = 100 * 1024 * 1024
SIZES = (224, 320, 640)


class Classifier:
    def __init__(self, bundle, name):
        with zipfile.ZipFile(bundle) as z:
            for file, limit in (("best.onnx", MAX_MODEL), ("data.yaml", 1024 * 1024)):
                if z.getinfo(file).file_size > limit:
                    raise ValueError("The model is too large.")
            model, names = z.read("best.onnx"), json.loads(z.read("data.yaml"))["names"]
        self.name = name
        self.classes = [str(names[k]) for k in sorted(names, key=int)]
        try:
            self.net = cv2.dnn.readNetFromONNX(np.frombuffer(model, np.uint8))
            self.outputs = self.net.getUnconnectedOutLayersNames()
            self.size, self.segments = self._find_size()
        except cv2.error as e:
            raise ValueError("This model can't run on this PC.") from e
        self.lock = threading.Lock()

    def _find_size(self):
        for size in SIZES:                       # the exported model accepts only the size it was trained with
            try:
                out, parts = self._forward(np.zeros((size, size, 3), np.uint8))
            except cv2.error:
                continue
            segments = parts is not None
            if out.shape == (4 + len(self.classes) + MASK_VALUES * segments, 21 * (size // 32) ** 2):
                return size, segments
        raise ValueError("This is not a YOLO11 detection or segmentation model for HuskyLens.")

    def _forward(self, image):
        self.net.setInput(cv2.dnn.blobFromImage(image, 1 / 255, image.shape[1::-1], swapRB=True))
        outs = self.net.forward(self.outputs)
        found = next(o for o in outs if o.ndim < 4)
        return found.reshape(found.shape[-2:]), next((o[0] for o in outs if o.ndim == 4), None)

    def _outline(self, values, parts, box):
        """The outline of one object inside its box, in pixels of the model's picture, or None."""
        mask = cv2.resize(np.tensordot(values, parts, 1), (self.size, self.size), interpolation=cv2.INTER_LINEAR)
        inside = np.zeros((self.size, self.size), np.uint8)
        x0, y0 = (max(0, int(v)) for v in box[:2])
        window = slice(y0, max(0, int(np.ceil(box[1] + box[3])))), slice(x0, max(0, int(np.ceil(box[0] + box[2]))))
        inside[window] = mask[window] > 0
        contours, _ = cv2.findContours(inside, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
        largest = max(contours, key=cv2.contourArea, default=None)
        if largest is None or cv2.contourArea(largest) < 4:
            return None
        return cv2.approxPolyDP(largest, 0.7, True)[:, 0] + 0.5

    def run(self, jpeg, threshold=0.5):
        """Returns (boxes, milliseconds). Boxes are fractions of the picture: x, y, w, h from the top left.

        With a segmentation model they also have an outline: a list of [x, y].
        """
        image = cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_COLOR)
        if image is None:
            raise ValueError("The camera sent a picture that can't be read.")
        height, width = image.shape[:2]
        scale = self.size / max(height, width)
        w, h = round(width * scale), round(height * scale)
        left, top = (self.size - w) // 2, (self.size - h) // 2
        square = np.zeros((self.size, self.size, 3), np.uint8)        # whole picture, padded like in training
        square[top:top + h, left:left + w] = cv2.resize(image, (w, h), interpolation=cv2.INTER_AREA)
        started = time.perf_counter()
        with self.lock:
            out, parts = self._forward(square)
        ms = (time.perf_counter() - started) * 1000
        last = 4 + len(self.classes)
        scores = out[4:last].max(axis=0)
        keep = scores >= threshold
        out, scores = out[:, keep], scores[keep]
        ids = out[4:last].argmax(axis=0)
        cx, cy, bw, bh = out[:4]
        boxes = np.stack([cx - bw / 2, cy - bh / 2, bw, bh], axis=1)
        picked = cv2.dnn.NMSBoxesBatched(boxes.tolist(), scores.tolist(), ids.tolist(), threshold, 0.45) if len(boxes) else []
        found = []
        for i in np.array(picked, dtype=int).flatten():
            x0, y0 = max(0, (boxes[i][0] - left) / w), max(0, (boxes[i][1] - top) / h)
            x1, y1 = min(1, (boxes[i][0] + boxes[i][2] - left) / w), min(1, (boxes[i][1] + boxes[i][3] - top) / h)
            if x1 > x0 and y1 > y0:
                found.append({"label": self.classes[ids[i]], "score": round(float(scores[i]), 3),
                              "x": round(float(x0), 4), "y": round(float(y0), 4), "w": round(float(x1 - x0), 4), "h": round(float(y1 - y0), 4)})
                outline = self._outline(out[last:, i], parts, boxes[i]) if self.segments else None
                if outline is not None:
                    points = np.clip((outline - (left, top)) / (w, h), 0, 1)
                    found[-1]["outline"] = [[round(float(x), 4), round(float(y), 4)] for x, y in points]
        return sorted(found, key=lambda b: -b["score"]), round(ms, 1)
