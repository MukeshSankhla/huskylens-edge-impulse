"""Runs a trained YOLO11 model on this PC, on live pictures from the camera. No installation on the camera needed.

A model bundle is the huskylens.zip from the learning block, or helper/sample.zip (cat and dog).
"""
import json
import threading
import time
import zipfile

import cv2
import numpy as np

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
            self.size = self._find_size()
        except cv2.error as e:
            raise ValueError("This model can't run on this PC.") from e
        self.lock = threading.Lock()

    def _find_size(self):
        for size in SIZES:                       # the exported model accepts only the size it was trained with
            try:
                out = self._forward(np.zeros((size, size, 3), np.uint8))
            except cv2.error:
                continue
            if out.shape == (4 + len(self.classes), 21 * (size // 32) ** 2):
                return size
        raise ValueError("This is not a YOLO11 detection model for HuskyLens.")

    def _forward(self, image):
        self.net.setInput(cv2.dnn.blobFromImage(image, 1 / 255, image.shape[1::-1], swapRB=True))
        out = self.net.forward()
        return out.reshape(out.shape[-2:])

    def run(self, jpeg, threshold=0.5):
        """Returns (boxes, milliseconds). Boxes are fractions of the picture: x, y, w, h from the top left."""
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
            out = self._forward(square)
        ms = (time.perf_counter() - started) * 1000
        scores = out[4:].max(axis=0)
        keep = scores >= threshold
        out, scores = out[:, keep], scores[keep]
        ids = out[4:].argmax(axis=0)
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
        return sorted(found, key=lambda b: -b["score"]), round(ms, 1)
