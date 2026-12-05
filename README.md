# PIXY — Local Face-Aware Webcam Companion

PIXY is a Linux-first, local companion for a webcam. It detects faces with OpenCV YuNet, recognises people who have explicitly enrolled with OpenCV SFace, and announces recognised arrivals through local speech. It is designed to keep the camera loop responsive while voice synthesis runs separately.

This repository contains the **local Python companion**. It is separate from the Chrome-based PIXY·CHAT project.

## Current status

- ✅ One integrated entry point: `pixy.py` (watch, enroll, camera discovery, recovery, and queued speech).
- ✅ Camera discovery uses Linux device names instead of assuming a fixed `/dev/videoN` number.
- ✅ Multi-sample enrollment; legacy one-vector profiles remain readable.
- ✅ Local YuNet and SFace model loading.
- ✅ Local Qwen3-TTS HTTP integration, with `spd-say` / `espeak-ng` fallback.
- ✅ Five unit tests pass; syntax check, model load, local-service checks, and camera fallback smoke test passed on the development machine.
- ⚠️ The named EMEET PIXY device was listed as a virtual camera but could not be opened through OpenCV during the latest check. The app fell back to the working integrated webcam.
- ⚠️ Qwen3-TTS health is reachable, but a complete generated-audio playback test has not yet been performed.
- ⏳ Ollama is reachable locally but is not yet connected to the event-response logic.
- ⏳ EMEET PTZ/gimbal control and automatic service startup are not implemented in this Python app yet.

See [HANDOFF.md](HANDOFF.md) for the verified machine state, architecture, gaps, and next steps.

## Run it

Python 3.12 is the currently tested environment. On Linux Mint / Ubuntu:

```bash
cd ~/pixel
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python download_models.py
.venv/bin/python pixy.py --self-test
```

If the project already has a working `.venv` and model files, do not recreate them; run the self-test first.

List detected video devices:

```bash
.venv/bin/python pixy.py --list-cameras
```

Enroll a consenting person (this replaces that person's stored profile):

```bash
.venv/bin/python pixy.py --enroll YOUR_NAME --preview
```

Run the companion with a live preview:

```bash
.venv/bin/python pixy.py --preview
```

Run headless:

```bash
.venv/bin/python pixy.py
```

Useful options:

- `--camera 0` selects a specific numeric video index. Default `auto` prefers a device named EMEET PIXY, then falls back to an available webcam.
- `--samples 20` sets the number of independent enrollment samples.
- `--threshold 0.363` changes the SFace cosine-similarity threshold. Calibrate against real camera conditions before relying on recognition.
- `--no-voice` disables speech.
- `--speaker Aiden` selects the local Qwen3-TTS voice.
- `--self-test` checks imports, model files, local face database readability, and local service availability.

## Local services

The preferred speech endpoint is a local Qwen3-TTS service at `http://127.0.0.1:8766`:

- `GET /health`
- `POST /synthesize` with JSON `{"text":"...","speaker":"Aiden"}`, returning WAV audio.

The model is loaded lazily by the separate local service. If it is unavailable, PIXY tries `spd-say`, then `espeak-ng`. The speech queue runs on a worker thread so camera processing does not wait for synthesis.

Ollama may be available on `http://127.0.0.1:11434`. It is detected by the self-test only; this release does not send prompts to an LLM.

## Privacy and security

Face embeddings are biometric data. Enroll only people who have been informed and have agreed. The face database, camera captures, logs, audio, model weights, virtual environment, and credentials must remain local.

The GitHub repository intentionally excludes:

- `.env` and other secret files
- `faces.npz` and other biometric databases
- camera images, audio recordings, and logs
- ONNX model weights
- Python virtual environments and caches

No cloud API key is required for the local detection and speech path. Any credential previously pasted into a chat or log should be revoked and replaced. Never put a key in this repository.

## Models

`download_models.py` downloads these model files from OpenCV Zoo:

- YuNet face detector: `face_detection_yunet_2023mar.onnx`
- SFace face recogniser: `face_recognition_sface_2021dec.onnx`

Model files are intentionally not committed. Review the upstream OpenCV Zoo licensing and model terms before redistribution.

## Development

Run the offline unit tests:

```bash
.venv/bin/python -m py_compile pixy.py download_models.py test_pixy.py
.venv/bin/python -m unittest -v test_pixy.py
```

Do not run the legacy `watch.py` and `supervisor.py` alongside `pixy.py` against the same camera. The new entry point performs its own camera recovery and multi-sample matching.
