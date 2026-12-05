# PIXY Engineering Handoff

**Last verified:** 2026-12-05  
**Project:** Local Python face-aware webcam companion  
**Repository:** `PIXY`  
**Status:** Integrated prototype; not yet production-ready.

## 1. What this project is

PIXY is a local Linux application that:

1. Opens an available webcam using Linux video-device names.
2. Detects faces with OpenCV YuNet.
3. Recognises consenting, previously enrolled people with OpenCV SFace.
4. Announces a recognised arrival through a local voice backend.
5. Recovers from camera open/read failures without killing the whole process.

The main entry point is now `pixy.py`. It combines enrollment, camera discovery, recognition, and a queued speech worker. The older `enroll.py`, `watch.py`, and `supervisor.py` remain on the development machine as historical scripts; they are not the recommended runtime.

This repo covers the local Python app. A separate repository named `pixy-shithead` contains a Chrome-based PIXY·CHAT web app. Do not merge the two architectures without an explicit product decision.

## 2. Development machine — observed facts

The following values were read from the connected Linux machine on 2026-12-05:

| Item | Observed |
|---|---|
| OS | Linux Mint 22.3 |
| Kernel | 7.0.0-42-generic |
| Python | 3.12.3 |
| CPU | Intel Core i7-1165G7, 4 cores / 8 threads |
| RAM | 15 GiB total; about 3.5 GiB available at check time |
| Camera stack | Linux V4L2 |
| Local LLM API | Ollama responds at 127.0.0.1:11434 |
| Local TTS API | Qwen3-TTS responds at 127.0.0.1:8766 |

OpenCV inference is currently configured for CPU use. No GPU inference path has been configured or verified.

## 3. Current code and responsibilities

| File | Responsibility |
|---|---|
| `pixy.py` | Main CLI: camera inventory/open/retry, YuNet detection, SFace matching, consent-based enrollment, queued voice output, self-test |
| `download_models.py` | Downloads YuNet and SFace ONNX files from OpenCV Zoo |
| `requirements.txt` | Minimal Python package requirements |
| `test_pixy.py` | Offline unit tests for normalisation and identity matching |
| `.gitignore` | Excludes credentials, biometric data, recordings, logs, model weights, and virtual environments |

The following files exist on the development machine but are legacy / not part of this GitHub release:

- `enroll.py`: uses a fixed camera index and writes one averaged 128-element embedding per person.
- `watch.py`: uses a fixed camera index, one-vector matching, and a legacy recognition threshold.
- `supervisor.py`: camera heartbeat/retry loop only; it does not run face recognition or speech.
- `tts.py`, `setkey.py`, `keytest.py`: old cloud TTS / DashScope key experiments. The current `pixy.py` does not read `.env` or require cloud credentials.

Do not run the legacy watcher/supervisor at the same time as `pixy.py`; duplicate camera ownership can make a device appear busy.

## 4. Camera findings — important

The device names and indices observed on 2026-12-05 were:

| Device | Kernel name |
|---|---|
| `/dev/video0` | Integrated_Webcam_HD: Integrate |
| `/dev/video1` | Integrated_Webcam_HD: Integrate |
| `/dev/video2` | Integrated_Webcam_HD: Integrate |
| `/dev/video3` | Integrated_Webcam_HD: Integrate |
| `/dev/video11` | EMEET PIXY (virtual) |

A direct OpenCV probe could not open `/dev/video11`. The automatic selection logic correctly fell back to `/dev/video0`, which returned a valid 640×480 frame. This is a verified smoke test of camera fallback, **not** proof that the EMEET PIXY camera or gimbal is working.

Camera indices can change after reboot/replug. Use:

```bash
.venv/bin/python pixy.py --list-cameras
```

Then, once the EMEET V4L2 device is actually available to OpenCV, test it explicitly:

```bash
.venv/bin/python pixy.py --camera 11 --preview
```

Do not assume the number 11 will remain stable. The auto mode prefers a device whose kernel name contains EMEET PIXY and then tries other webcams.

**PTZ/gimbal control is not implemented in this Python release.** The camera being listed as a virtual device does not mean OpenCV can open it or that this app can command pan/tilt/zoom.

## 5. Face detection and recognition

- Detector: YuNet, model `yunet.onnx`.
- Recogniser: SFace, model `sface.onnx`.
- Embeddings: 128-element float vectors, normalised before comparison.
- Default detector score threshold: 0.55.
- Default recognition cutoff: SFace cosine similarity 0.363.
- The cutoff is an initial operating point, not a guarantee. Validate false accept/reject rates with the actual camera, lighting, distance, and consented test subjects before use.

The existing local face database was successfully read during the self-test. Its stored entries use the legacy 1-D shape `(128,)`. This older format is still supported.

New enrollment stores multiple independent samples as an `(N,128)` matrix rather than averaging all captures into one vector. Matching uses the maximum sample similarity. Re-enroll profiles only when the relevant person is present and has agreed:

```bash
.venv/bin/python pixy.py --enroll NAME --preview
```

This replaces that name's old local profile. The database is written atomically and assigned owner-only permissions where supported.

## 6. Speech and local models

### Qwen3-TTS

A separate Qwen3-TTS service was observed listening locally on port 8766. Its health endpoint returned:

- `ok: true`
- model: `Qwen3-TTS-12Hz-0.6B-CustomVoice`
- `model_loaded: false` at the time of the check (lazy loading).

The new app posts text and a supported speaker name to `/synthesize`. It accepts WAV bytes and plays them with `ffplay` or `aplay`. If the service or playback fails, it falls back to `spd-say`, then `espeak-ng`.

**Not yet verified:** a full Qwen synthesis and audible playback from the new app. Health-check success alone does not prove that the model loads, generates, and plays correctly.

A different local service on port 8765 was identified as the Pixi Reader server. It is unrelated to the Qwen3-TTS endpoint. Do not change or stop it as part of this project.

### Ollama

The Ollama tags endpoint responded. Models visible at the time included:

- `huihui_ai/qwen2.5-abliterate:3b`
- `llama3.2:3b`
- `gemma3:4b`
- `qwen3:4b`

The current PIXY app does not call Ollama. LLM-generated event responses are a future feature; never run an LLM on every camera frame. Keep perception local and continuous, and call an LLM only for meaningful events with cooldowns and bounded budgets.

## 7. Verification performed

The following checks were run against the development machine:

| Check | Result |
|---|---|
| Python syntax compilation for new scripts | PASS |
| Unit tests | PASS — 5 tests |
| YuNet and SFace model files present | PASS |
| YuNet and SFace load through OpenCV | PASS |
| Local face database readable | PASS (legacy shape supported) |
| Qwen3-TTS health endpoint | PASS (model not loaded yet) |
| Ollama API responds | PASS |
| Camera inventory | PASS |
| Automatic camera open | PASS — fell back from inaccessible EMEET virtual device to integrated webcam |
| Full face recognition in live preview | NOT YET TESTED |
| End-to-end generated speech playback | NOT YET TESTED |
| EMEET PTZ/gimbal command | NOT IMPLEMENTED |

OpenCV emitted a backend warning about target selection; the models nevertheless loaded successfully. Do not mistake this warning for a failed model load.

## 8. Setup and operation

From the project directory:

```bash
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python download_models.py
.venv/bin/python pixy.py --self-test
```

If `.venv`, the packages, and model weights already exist, keep them and run the self-test instead of reinstalling.

List cameras:

```bash
.venv/bin/python pixy.py --list-cameras
```

Enroll a consenting person:

```bash
.venv/bin/python pixy.py --enroll NAME --preview
```

Start the app with preview:

```bash
.venv/bin/python pixy.py --preview
```

Headless mode:

```bash
.venv/bin/python pixy.py
```

Run tests:

```bash
.venv/bin/python -m py_compile pixy.py download_models.py test_pixy.py
.venv/bin/python -m unittest -v test_pixy.py
```

Stop the live app with Ctrl+C in its terminal, or press Q in the preview window.

## 9. Privacy and credential handling

The following files are strictly local and must never be committed:

- `.env` — may contain a cloud API credential.
- `faces.npz` — biometric face embeddings.
- `cam*.jpg` and other captured images.
- `*.wav`, `*.mp3` — test or captured audio.
- `*.onnx` and companion model files — large model weights.
- `agent.log`, other logs, and runtime state.
- `.venv/`, caches, and machine-specific configuration.

The repository's `.gitignore` excludes these. Before any future push, inspect the staged file list and verify none of these patterns are included.

A cloud API credential was previously pasted into a chat during troubleshooting. Treat any credential exposed that way as compromised and revoke/replace it in its provider console. The new local PIXY path does not need that credential.

Face data is sensitive biometric information. Only enroll people who have been told what the system does and have agreed. Keep the database encrypted at rest when moving it to removable storage. Do not publish identities, face data, or camera captures.

## 10. Prioritised remaining work

1. **Re-enrol consenting profiles** using the multi-sample workflow. The old profiles are one-vector legacy data.
2. **Restore the EMEET camera path** so OpenCV can open the PIXY device directly. Confirm the camera is not held by EMEET Studio, a browser, or another capture process.
3. **Test full speech** with one short announcement and verify Qwen3-TTS generation and speaker playback. Confirm fallback works if the local TTS service is unavailable.
4. **Run a controlled live recognition session** in varied lighting and distances; tune the threshold against false accepts and false rejects.
5. **Add optional event-driven Ollama responses** only after face recognition and speech are stable. Keep hard limits, cooldowns, and deterministic fallbacks.
6. **Add a systemd user service** only after the interactive run is reliable. Do not enable automatic startup before the user approves it.
7. **Implement PTZ control** only after the EMEET camera/driver interface is identified and verified.

## 11. Design constraints

- No cloud requirement for baseline face detection, matching, and local speech.
- No camera frames or embeddings sent to a model provider.
- Speech synthesis must not block the camera loop.
- No passwordless sudo or automatic system changes.
- The app must report what it can actually access; never label an inaccessible EMEET device as active.
- Keep changes reversible and test each subsystem before calling it complete.
