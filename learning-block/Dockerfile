FROM python:3.11-slim

RUN apt-get update && apt-get install -y --no-install-recommends libgl1 libglib2.0-0 curl && rm -rf /var/lib/apt/lists/*

WORKDIR /app
# CPU build of PyTorch: works on every Edge Impulse plan. For GPU training,
# remove --index-url and set "indRequiresGpu" to true in parameters.json.
RUN pip install --no-cache-dir torch==2.11.0 torchvision --index-url https://download.pytorch.org/whl/cpu
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

# Training jobs may have no network access, so fetch the weights at build time.
# mobile_sam.pt traces the outlines for segmentation.
RUN curl -fL -O https://github.com/ultralytics/assets/releases/download/v8.3.0/yolo11n.pt \
         -O https://github.com/ultralytics/assets/releases/download/v8.3.0/yolo11n-seg.pt \
         -O https://github.com/ultralytics/assets/releases/download/v8.4.0/mobile_sam.pt

COPY train.py ./
ENTRYPOINT ["python3", "-u", "train.py"]
