"""Turns huskylens.zip from the learning block into a HuskyLens V2 installer.

Does what DFRobot's package generator does (github.com/DFRobot/onnx2kmodel, MIT),
without its window. The conversion itself runs their unmodified convertor.py.
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

VENDOR = Path(__file__).with_name("vendor") / "onnx2kmodel"
sys.path.insert(0, str(VENDOR))
import data_preparation as dp  # noqa: E402

# task: (name in the file name, the camera's program for it, extra settings)
TASKS = {"detect": ("det", "object-detection-detector", ()), "segment": ("seg", "object-segmentation-segment", ("msk_thres",))}
LANGUAGES = ["en", "zh-CN", "zh-TW", "fr", "ko", "es", "pt-BR", "ja"]
ALLOWED = re.compile(r"best\.onnx|data\.yaml|(images|labels)/train/[\w-]+\.(jpg|txt)")
MAX_UNPACKED = 500 * 1024 * 1024


def clean_app_name(name):
    name = " ".join(name.split())
    if not re.fullmatch(r"[A-Za-z0-9 ]{1,24}", name):
        raise ValueError("Use 1 to 24 English letters, digits or spaces for the app name.")
    return name


def unpack(bundle, target):
    with zipfile.ZipFile(bundle) as z:
        if sum(i.file_size for i in z.infolist()) > MAX_UNPACKED:
            raise ValueError("The model bundle is too large.")
        for info in z.infolist():
            if not ALLOWED.fullmatch(info.filename):
                raise ValueError(f"Unexpected file in the model bundle: {info.filename}")
            z.extract(info, target)


def build(bundle, app_name, out_dir, threshold=0.6, log=print):
    app_name = clean_app_name(app_name)
    application = app_name.replace(" ", "_")
    out_dir = Path(out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    # nncase has trouble with long paths, so work in the temp folder
    with tempfile.TemporaryDirectory(prefix="hs-", ignore_cleanup_errors=True) as tmp:
        work = Path(tmp)
        source, model_in, model_out = work / "src", work / "model_input", work / "model_output"
        unpack(bundle, source)
        info = dp.prepare_yolo_source(source, model_in, source / "best.onnx")
        if info["series"] != "YOLO11n" or info["task"] not in TASKS or info["size"] not in dp.SUPPORTED_SIZES:
            raise ValueError(f"Not a YOLO11n detection or segmentation model for HuskyLens: {info['series']}, {info['task']}, {info['size']}")
        task, (short, program, extra) = info["task"], TASKS[info["task"]]
        labels = dp.validate_training_source(task, Path(info["train_dir"]), info["names"])
        picked = dp.sample_calibration_images(task, info["names"], info["train_dir"], labels, model_in)
        log(f"Calibrating with {picked['selected']} images")

        names = info["name_list"]
        model_out.mkdir()
        (work / "dump").mkdir()
        conf = {"conf": {
            "application": application,
            "defconfig": {"conf_thres": threshold, "det_thres": threshold, "nms_thres": 0.2, **dict.fromkeys(extra, threshold)},
            "infer_isp": {"format": "BG3P", "channel": 3, "width": 864, "height": 486},
            "fps_limit": 15,
            "model_info": [{"name": program, "filename": f"{application}.kmodel"}],
            "model_attach": {"classes": {"en": names, "zh-CN": names, "zh-TW": names}}}}
        desc = {"desc": {
            "application_name": dict.fromkeys(LANGUAGES, app_name),
            "application_title": dict.fromkeys(LANGUAGES, app_name),
            "base_model": f"yolo11n-{short}", "stream": True, "version": "0.2"}}
        for filename, content in (("conf.json", conf), ("desc.json", desc)):
            (model_out / filename).write_text(json.dumps(content, ensure_ascii=False, indent=4), encoding="utf-8")
        shutil.copy(VENDOR / "icon.png", model_out / "icon.png")
        (model_out / f"app.{application}").touch()
        toml = work / "kmodel_conf.toml"      # convertor.py rewrites this file
        shutil.copy(VENDOR / "kmodel_conf.toml", toml)

        base = f"{application}-YOLO11n-{short}-{info['size'][0]}"
        log("Converting for the K230 chip (this can take a few minutes)")
        # nncase asks for .NET 7; let it use a newer installed runtime
        env = {**os.environ, "DOTNET_ROLL_FORWARD": "Major", "PYTHONUTF8": "1"}
        run = subprocess.run(
            [sys.executable, str(VENDOR / "convertor.py"), str(model_in / "best.onnx"),
             str(model_out / f"{application}.kmodel"), str(model_in / "images" / "train"), str(toml), base, str(work)],
            cwd=work, env=env, capture_output=True, text=True, encoding="utf-8", errors="replace")
        built = list(work.glob(f"{base}.*.zip"))
        if run.returncode or not built or not (model_out / f"{application}.kmodel").stat().st_size:
            raise RuntimeError("Conversion failed:\n" + (run.stdout + run.stderr)[-3000:])
        return Path(shutil.copy2(built[0], out_dir / built[0].name))


if __name__ == "__main__":
    print(build(sys.argv[1], sys.argv[2], sys.argv[3]))
