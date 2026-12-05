#!/usr/bin/env python3
"""Download the YuNet and SFace ONNX files from the OpenCV Zoo repository."""
from pathlib import Path
import os
import urllib.request

ROOT = Path(__file__).resolve().parent
MODELS = {
    "yunet.onnx": "https://raw.githubusercontent.com/opencv/opencv_zoo/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx",
    "sface.onnx": "https://raw.githubusercontent.com/opencv/opencv_zoo/main/models/face_recognition_sface/face_recognition_sface_2021dec.onnx",
}


def main() -> int:
    for filename, url in MODELS.items():
        target = ROOT / filename
        if target.is_file() and target.stat().st_size > 10_000:
            print(f"Already present: {filename} ({target.stat().st_size:,} bytes)")
            continue
        temporary = target.with_suffix(target.suffix + ".download")
        print(f"Downloading {filename} ...", flush=True)
        request = urllib.request.Request(url, headers={"User-Agent": "PIXY-setup/1.0"})
        try:
            with urllib.request.urlopen(request, timeout=90) as response, temporary.open("wb") as out:
                while True:
                    chunk = response.read(1024 * 1024)
                    if not chunk:
                        break
                    out.write(chunk)
            if temporary.stat().st_size < 10_000:
                raise RuntimeError(f"download looks too small ({temporary.stat().st_size} bytes)")
            os.replace(temporary, target)
            print(f"Saved: {filename} ({target.stat().st_size:,} bytes)")
        except Exception:
            temporary.unlink(missing_ok=True)
            raise
    print("Model downloads complete.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

[executed on device: Z (c7320ae1-9a22-493d-9666-93d1ada563ea)]