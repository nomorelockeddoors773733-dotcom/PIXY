#!/usr/bin/env python3
"""PIXY local face-aware webcam companion.

All face processing remains on this machine. No camera frames or biometric
embeddings are sent to a cloud service. Qwen3-TTS is an optional local voice
backend at 127.0.0.1:8766; speech-dispatcher is the fallback.
"""
from __future__ import annotations

import argparse
import json
import logging
import os
import queue
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parent
YUNET = ROOT / "yunet.onnx"
SFACE = ROOT / "sface.onnx"
FACE_DB = ROOT / "faces.npz"
LOG_FILE = ROOT / "agent.log"
TTS_URL = "http://127.0.0.1:8766/synthesize"
TTS_HEALTH = "http://127.0.0.1:8766/health"
OLLAMA_TAGS = "http://127.0.0.1:11434/api/tags"
SFACE_COSINE_THRESHOLD = 0.363
DETECTOR_THRESHOLD = 0.55
ANNOUNCEMENT_COOLDOWN = 60.0
REENTRY_SECONDS = 10.0
VOICE_LINES = (
    "Well well, if it isn't {name}.",
    "{name} has entered the building.",
    "Ah, {name}. My favourite carbon-based process.",
    "I see {name}. I am legally obliged to be pleased.",
)


@dataclass
class Camera:
    index: int
    name: str
    capture: cv2.VideoCapture


def configure_logging() -> None:
    ROOT.mkdir(parents=True, exist_ok=True)
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(message)s",
        handlers=[
            logging.StreamHandler(sys.stdout),
            logging.FileHandler(LOG_FILE, encoding="utf-8"),
        ],
    )


def camera_inventory() -> list[tuple[int, str]]:
    devices: list[tuple[int, str]] = []
    for name_file in sorted(Path("/sys/class/video4linux").glob("video*/name")):
        try:
            index = int(name_file.parent.name.replace("video", ""))
            label = name_file.read_text(encoding="utf-8").strip()
            devices.append((index, label))
        except (OSError, ValueError):
            continue
    return devices


def camera_candidates(requested: str) -> list[tuple[int, str]]:
    inventory = camera_inventory()
    if requested != "auto":
        try:
            index = int(requested)
        except ValueError as exc:
            raise ValueError("--camera must be 'auto' or a numeric /dev/video index") from exc
        return [(index, dict(inventory).get(index, "manually selected camera"))]

    # Prefer the named PIXY device. If it is unavailable, fall back to a working
    # integrated webcam rather than silently assuming an old /dev/video number.
    def priority(item: tuple[int, str]) -> tuple[int, int]:
        idx, label = item
        lower = label.lower()
        if "emeet pixy" in lower or ("emeet" in lower and "pixy" in lower):
            return (0, idx)
        if "webcam" in lower or "integrated" in lower:
            return (1, idx)
        return (2, idx)

    return sorted(inventory, key=priority) or [(i, f"/dev/video{i}") for i in range(8)]


def open_camera(requested: str, width: int = 640, height: int = 480) -> Camera:
    failures = []
    for index, label in camera_candidates(requested):
        cap = cv2.VideoCapture(index, cv2.CAP_V4L2)
        if not cap.isOpened():
            cap.release()
            failures.append(f"video{index} ({label}): could not open")
            continue
        cap.set(cv2.CAP_PROP_FRAME_WIDTH, width)
        cap.set(cv2.CAP_PROP_FRAME_HEIGHT, height)
        cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)
        ok, frame = cap.read()
        if ok and frame is not None and frame.size:
            logging.info("Camera ready: /dev/video%s — %s — %sx%s",
                         index, label, frame.shape[1], frame.shape[0])
            return Camera(index=index, name=label, capture=cap)
        cap.release()
        failures.append(f"video{index} ({label}): opened but no frame")
    raise RuntimeError("No usable camera. " + "; ".join(failures))


def load_models():
    missing = [str(p) for p in (YUNET, SFACE) if not p.is_file()]
    if missing:
        raise FileNotFoundError(
            "Missing model file(s): " + ", ".join(missing)
            + ". Run: python3 download_models.py"
        )
    cv2.setNumThreads(2)
    detector = cv2.FaceDetectorYN.create(
        str(YUNET), "", (640, 480), DETECTOR_THRESHOLD, 0.30, 5000
    )
    recognizer = cv2.FaceRecognizerSF.create(str(SFACE), "")
    return detector, recognizer


def normalise(vector: np.ndarray) -> np.ndarray:
    v = np.asarray(vector, dtype=np.float32).reshape(-1)
    norm = float(np.linalg.norm(v))
    if not np.isfinite(norm) or norm < 1e-8:
        raise ValueError("Invalid zero-length face embedding")
    return v / norm


def load_face_database() -> dict[str, np.ndarray]:
    if not FACE_DB.is_file():
        return {}
    result: dict[str, np.ndarray] = {}
    with np.load(FACE_DB, allow_pickle=False) as archive:
        for name in archive.files:
            values = np.asarray(archive[name], dtype=np.float32)
            if values.ndim == 1:
                if values.size == 128:
                    result[name] = normalise(values)
            elif values.ndim == 2 and values.shape[1] == 128 and values.shape[0]:
                rows = np.stack([normalise(row) for row in values])
                result[name] = rows
    return result


def best_match(embedding: np.ndarray, database: dict[str, np.ndarray],
               threshold: float = SFACE_COSINE_THRESHOLD) -> tuple[str, float]:
    vector = normalise(embedding)
    best_name, best_score = "stranger", -1.0
    for name, reference in database.items():
        ref = np.asarray(reference, dtype=np.float32)
        if ref.ndim == 1:
            score = float(normalise(ref) @ vector)
        elif ref.ndim == 2 and ref.shape[1] == vector.size:
            refs = np.stack([normalise(row) for row in ref])
            score = float(np.max(refs @ vector))
        else:
            continue
        if score > best_score:
            best_name, best_score = name, score
    return (best_name, best_score) if best_score >= threshold else ("stranger", best_score)


class VoiceWorker:
    """Serial speech queue; camera processing never waits for synthesis."""
    def __init__(self, enabled: bool = True, speaker: str = "Aiden"):
        self.enabled = enabled
        self.speaker = speaker
        self.jobs: queue.Queue[str | None] = queue.Queue(maxsize=3)
        self.thread = threading.Thread(target=self._run, daemon=True, name="pixy-voice")
        if enabled:
            self.thread.start()

    def say(self, text: str) -> None:
        if not self.enabled:
            return
        try:
            self.jobs.put_nowait(text)
        except queue.Full:
            logging.warning("Speech queue full; dropping announcement")

    def _run(self) -> None:
        while True:
            text = self.jobs.get()
            try:
                if text is None:
                    return
                self._speak(text)
            finally:
                self.jobs.task_done()

    def _speak(self, text: str) -> None:
        try:
            payload = json.dumps({"text": text, "speaker": self.speaker}).encode("utf-8")
            request = urllib.request.Request(
                TTS_URL, data=payload,
                headers={"Content-Type": "application/json"}, method="POST"
            )
            with urllib.request.urlopen(request, timeout=420) as response:
                audio = response.read()
            if not audio.startswith(b"RIFF"):
                raise RuntimeError("Qwen3-TTS did not return a WAV file")
            with tempfile.NamedTemporaryFile(prefix="pixy-", suffix=".wav", delete=False) as f:
                f.write(audio)
                audio_path = f.name
            try:
                player = shutil.which("ffplay") or shutil.which("aplay")
                if not player:
                    raise RuntimeError("Neither ffplay nor aplay is installed")
                if Path(player).name == "ffplay":
                    command = [player, "-nodisp", "-autoexit", "-loglevel", "error", audio_path]
                else:
                    command = [player, "-q", audio_path]
                subprocess.run(command, stdin=subprocess.DEVNULL,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                               check=False, timeout=180)
                logging.info("Spoke using local Qwen3-TTS")
            finally:
                try:
                    os.unlink(audio_path)
                except OSError:
                    pass
        except Exception as exc:
            fallback = shutil.which("spd-say") or shutil.which("espeak-ng")
            if fallback:
                try:
                    subprocess.run([fallback, text], stdin=subprocess.DEVNULL,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                   check=False, timeout=45)
                    logging.warning("Qwen3-TTS unavailable; used %s: %s",
                                    Path(fallback).name, exc)
                    return
                except Exception as fallback_exc:
                    logging.error("Speech fallback failed: %s", fallback_exc)
            else:
                logging.error("No usable voice backend: %s", exc)

    def close(self) -> None:
        if self.enabled:
            try:
                self.jobs.put_nowait(None)
            except queue.Full:
                logging.warning("Speech queue still busy during shutdown")


def enroll(name: str, requested_camera: str, target_samples: int,
           preview: bool) -> int:
    if not name or len(name) > 40 or any(c in name for c in "/\\\0"):
        raise ValueError("Choose a short name without path characters")
    detector, recognizer = load_models()
    camera = open_camera(requested_camera)
    samples: list[np.ndarray] = []
    frame_count = 0
    logging.info("Enrollment for '%s': look at the camera; collecting %s samples.",
                 name, target_samples)
    try:
        while len(samples) < target_samples:
            ok, frame = camera.capture.read()
            if not ok or frame is None:
                raise RuntimeError("Camera stopped during enrollment")
            frame_count += 1
            detector.setInputSize((frame.shape[1], frame.shape[0]))
            _, faces = detector.detect(frame)
            if faces is not None and len(faces):
                # Use the largest detected face to avoid accidentally enrolling
                # a bystander in the background.
                face = max(faces, key=lambda row: float(row[2] * row[3]))
                if frame_count % 5 == 0:
                    aligned = recognizer.alignCrop(frame, face)
                    samples.append(normalise(recognizer.feature(aligned)))
            if preview:
                shown = frame.copy()
                if faces is not None:
                    for face in faces:
                        x, y, w, h = face[:4].astype(int)
                        cv2.rectangle(shown, (x, y), (x + w, y + h), (0, 220, 120), 2)
                cv2.putText(shown, f"{name}: {len(samples)}/{target_samples}",
                            (12, 30), cv2.FONT_HERSHEY_SIMPLEX, 0.8, (0, 220, 120), 2)
                cv2.imshow("PIXY enrollment — Q to cancel", shown)
                if cv2.waitKey(1) & 0xFF in (ord("q"), 27):
                    logging.warning("Enrollment cancelled; database unchanged")
                    return 2
            elif frame_count % 30 == 0:
                logging.info("Enrollment samples: %s/%s", len(samples), target_samples)

        existing = load_face_database()
        # Store a matrix of independent unit embeddings. Matching takes the
        # maximum cosine score, avoiding the accuracy loss of one averaged vector.
        existing[name] = np.stack(samples).astype(np.float32)
        temp_path = FACE_DB.with_suffix(".npz.tmp")
        with temp_path.open("wb") as handle:
            np.savez_compressed(handle, **existing)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp_path, FACE_DB)
        try:
            os.chmod(FACE_DB, 0o600)
        except OSError:
            pass
        logging.info("Enrollment saved locally: %s (%s independent samples)",
                     name, len(samples))
        return 0
    finally:
        camera.capture.release()
        if preview:
            cv2.destroyAllWindows()


def run_watch(requested_camera: str, threshold: float, preview: bool,
              voice_enabled: bool, speaker: str, cooldown: float) -> int:
    detector, recognizer = load_models()
    database = load_face_database()
    if not database:
        logging.warning("No enrolled face profiles. Run: python3 pixy.py --enroll NAME")
    else:
        logging.info("Loaded %s local face profile(s): %s",
                     len(database), ", ".join(database.keys()))
    voice = VoiceWorker(enabled=voice_enabled, speaker=speaker)
    last_seen: dict[str, float] = {}
    last_spoken: dict[str, float] = {}
    line_number = 0
    camera: Camera | None = None
    failures = 0
    logging.info("PIXY ready. Press Q in preview or Ctrl+C in terminal to stop.")
    try:
        while True:
            if camera is None:
                try:
                    camera = open_camera(requested_camera)
                    failures = 0
                except Exception as exc:
                    failures += 1
                    delay = min(2 ** min(failures, 5), 30)
                    logging.error("Camera unavailable: %s; retrying in %ss", exc, delay)
                    time.sleep(delay)
                    continue

            ok, frame = camera.capture.read()
            if not ok or frame is None:
                failures += 1
                logging.warning("Camera read failed (%s/5)", failures)
                if failures >= 5:
                    camera.capture.release()
                    camera = None
                    time.sleep(min(2 ** min(failures, 5), 30))
                continue
            failures = 0
            detector.setInputSize((frame.shape[1], frame.shape[0]))
            _, faces = detector.detect(frame)
            now = time.monotonic()
            labels = []

            if faces is not None:
                # Draw all detected faces; identify each independently.
                for face in faces:
                    x, y, w, h = face[:4].astype(int)
                    try:
                        aligned = recognizer.alignCrop(frame, face)
                        embedding = recognizer.feature(aligned)
                        identity, score = best_match(embedding, database, threshold)
                    except Exception as exc:
                        logging.debug("Face feature error: %s", exc)
                        identity, score = "stranger", -1.0

                    label = f"{identity} {score:.2f}" if score >= 0 else identity
                    labels.append(label)
                    if identity != "stranger":
                        previous = last_seen.get(identity, 0.0)
                        last_seen[identity] = now
                        if now - previous > REENTRY_SECONDS and now - last_spoken.get(identity, 0.0) >= cooldown:
                            line = VOICE_LINES[line_number % len(VOICE_LINES)].format(name=identity)
                            line_number += 1
                            last_spoken[identity] = now
                            logging.info("Recognised %s (%.3f); queued announcement", identity, score)
                            voice.say(line)

                    if preview:
                        color = (0, 220, 120) if identity != "stranger" else (0, 165, 255)
                        cv2.rectangle(frame, (x, y), (x + w, y + h), color, 2)
                        cv2.putText(frame, label, (x, max(20, y - 8)),
                                    cv2.FONT_HERSHEY_SIMPLEX, 0.58, color, 2)

            if preview:
                cv2.putText(frame, f"PIXY  |  camera {camera.index}  |  {len(labels)} face(s)",
                            (12, frame.shape[0] - 14), cv2.FONT_HERSHEY_SIMPLEX,
                            0.55, (220, 220, 220), 1)
                cv2.imshow("PIXY — local face companion", frame)
                if cv2.waitKey(1) & 0xFF in (ord("q"), 27):
                    break
    except KeyboardInterrupt:
        logging.info("Stop requested from keyboard")
    finally:
        if camera is not None:
            camera.capture.release()
        if preview:
            cv2.destroyAllWindows()
        voice.close()
    logging.info("PIXY stopped")
    return 0


def self_test() -> int:
    problems = []
    for module in ("cv2", "numpy"):
        try:
            __import__(module)
            print(f"PASS dependency: {module}")
        except Exception as exc:
            problems.append(f"dependency {module}: {exc}")
    for model in (YUNET, SFACE):
        if model.is_file():
            print(f"PASS model file: {model.name} ({model.stat().st_size:,} bytes)")
        else:
            problems.append(f"missing model: {model.name}")
    try:
        detector, recognizer = load_models()
        print("PASS YuNet and SFace models load")
    except Exception as exc:
        problems.append(f"model load: {exc}")
    try:
        database = load_face_database()
        print("PASS local face DB:", {k: tuple(v.shape) for k, v in database.items()})
    except Exception as exc:
        problems.append(f"face database: {exc}")
    try:
        with urllib.request.urlopen(TTS_HEALTH, timeout=2) as response:
            data = json.loads(response.read().decode("utf-8"))
            print("TTS service:", "PASS" if data.get("ok") else "NOT READY",
                  "| loaded:", data.get("model_loaded"))
    except Exception as exc:
        print("TTS service: unavailable (speech fallback will be used):", str(exc)[:120])
    try:
        with urllib.request.urlopen(OLLAMA_TAGS, timeout=2) as response:
            print("Ollama local API: PASS" if response.status == 200
                  else f"Ollama local API: HTTP {response.status}")
    except Exception:
        print("Ollama local API: unavailable (LLM is not required for face recognition)")
    print("Camera devices:", camera_inventory())
    if problems:
        for problem in problems:
            print("FAIL", problem)
        return 1
    print("SELF-TEST PASSED")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="PIXY local face-aware webcam companion")
    parser.add_argument("--camera", default="auto",
                        help="auto (prefer named EMEET PIXY) or a numeric /dev/video index")
    parser.add_argument("--enroll", metavar="NAME",
                        help="enroll/update one consenting person's face profile")
    parser.add_argument("--samples", type=int, default=20,
                        help="independent face samples to collect (default: 20)")
    parser.add_argument("--threshold", type=float, default=SFACE_COSINE_THRESHOLD,
                        help=f"SFace cosine threshold (default: {SFACE_COSINE_THRESHOLD})")
    parser.add_argument("--cooldown", type=float, default=ANNOUNCEMENT_COOLDOWN,
                        help="minimum seconds between repeat announcements (default: 60)")
    parser.add_argument("--speaker", default="Aiden",
                        choices=("Ryan", "Aiden", "Vivian", "Serena", "Uncle_Fu",
                                 "Dylan", "Eric", "Ono_Anna", "Sohee"))
    parser.add_argument("--preview", action="store_true",
                        help="show a live OpenCV preview window")
    parser.add_argument("--no-voice", action="store_true",
                        help="disable all speech")
    parser.add_argument("--list-cameras", action="store_true",
                        help="list stable camera device names and IDs")
    parser.add_argument("--self-test", action="store_true",
                        help="check dependencies, model files, database and local services")
    args = parser.parse_args()

    configure_logging()
    if args.list_cameras:
        for index, label in camera_inventory():
            print(f"/dev/video{index}: {label}")
        return 0
    if args.self_test:
        return self_test()
    if args.samples < 5 or args.samples > 100:
        parser.error("--samples must be between 5 and 100")
    if not 0.0 <= args.threshold <= 1.0:
        parser.error("--threshold must be between 0 and 1")
    if args.cooldown < 0:
        parser.error("--cooldown cannot be negative")

    if args.enroll:
        return enroll(args.enroll, args.camera, args.samples,
                      preview=args.preview or bool(os.environ.get("DISPLAY")))
    return run_watch(args.camera, args.threshold, args.preview,
                     not args.no_voice, args.speaker, args.cooldown)


if __name__ == "__main__":
    raise SystemExit(main())

[executed on device: Z (c7320ae1-9a22-493d-9666-93d1ada563ea)]