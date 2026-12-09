# Pixi / EMEET PIXY — Shared Operating Context

**Purpose:** Shared, evidence-based context for Jan, Gemma, and any assistant helping operate or tune PixyControl on PC Z. Treat this file as the current project reference, not as proof that every physical behavior has been calibrated.

## Device and software
- Camera: EMEET PIXY, USB vendor/product ID `328f:00c0`.
- Host: PC Z, Linux.
- Controller UI: PixyControl (Electron app).
- Helper: `pixyd.py`, launched and owned by PixyControl. Do not restart or terminate it during normal operation.
- Camera video device observed: `/dev/video1`; virtual camera `/dev/video11`.
- The app and helper are currently running. Preserve them and any active work.

## Verified software/control envelope
- PixyControl source sets pan limits to **−150° through +150°**.
- PixyControl source sets tilt limits to **−52° through +90°**. The lower tilt restriction is intentional to avoid pointing into the base.
- The V4L2 camera controls independently report pan min/max `−540000/+540000` arc-seconds (equivalent to −150°/+150°), step `3600` arc-seconds (1°), and tilt min/max `−324000/+324000` arc-seconds (−90°/+90°). The app's tilt floor (−52°) is more conservative than the raw V4L2 range.
- Zoom control reports 100–150; last observed value was 114 (1.14×).
- The helper converts pan/tilt degrees to V4L2 arc-seconds using 3600 arc-seconds per degree.

## Last observed state (2026-12-03)
- V4L2 pan control read `+540000` arc-seconds = **+150.0°**, at the positive software endpoint.
- PixyControl UI OCR immediately after a keyboard test displayed **Pan +149.8°**, Tilt about +0.2°.
- The same UI had displayed Pan +20.0° before the test. A Left-arrow key was held for approximately 1.10 seconds; the later reading was +149.8°. This is an unexpectedly large change and is NOT a calibrated speed/time relationship. Do not infer degrees-per-second from this test.
- No physical hard-stop or full mechanical range calibration has been established. Software limits are not proof of safe mechanical limits.

## Direction and motion behavior — unresolved
- Renderer keyboard map: Left/A/Numpad4 maps to internal pan input `-1`; Right/D/Numpad6 maps to `+1`. Renderer then calls the helper with `pan: -x`, so Left produces positive helper pan and Right produces negative helper pan.
- Helper's vendor-HID jog maps positive pan input toward the positive pan limit and negative input toward the negative limit.
- Therefore, source-code behavior suggests Left drives toward positive pan and Right toward negative pan. Physical left/right orientation relative to the camera image still needs a controlled, observed verification.
- The last key test reached the positive endpoint too quickly/unexpectedly. Do not repeat long key holds as a calibration method.
- `goto` is an absolute-position operation and calls `jog.stop()` before setting the requested axis. It should only be used after the active control path, sign convention, and endpoint margin are understood.

## Operating rules for all assistants
1. Distinguish **software-reported limits**, **live controller readback**, **physical/mechanical limits**, and **assumptions**. Label each clearly.
2. Never assume the camera's physical left/right from screen arrows alone. Verify direction using a small, supervised movement away from an endpoint, then read back position and visually check the camera.
3. Do not command motion farther toward a reported endpoint. Current last-known pan is at +150°; treat that endpoint as a no-go until a fresh position read confirms otherwise.
4. Do not home, re-center, sweep, run long jogs, change limits, change acceleration/speed, or modify calibration automatically. Require explicit user authorization for motion or settings changes.
5. For tests, change one variable at a time; use short pulses, conservative speed, explicit stop, and position readback after each pulse. Stop immediately if direction, position, sound, vibration, or movement is unexpected.
6. Do not estimate stopping distance, acceleration, inertia, or safe travel from the single 1.10-second key test. Measure them with controlled short tests first.
7. Keep a margin inside the software endpoints for normal operation. A proposed initial pan working range is **−140° to +140°**, but this is a conservative proposal, not yet configured or validated. Keep the existing tilt range **−52° to +90°** unless the user explicitly approves a change.
8. Avoid direct HID writes, raw device writes, or bypassing PixyControl. Prefer the supported PixyControl UI/API/helper path.
9. Preserve the running PixyControl app and helper. Do not kill, restart, or disconnect them as a troubleshooting shortcut.
10. Report what was actually executed and what readback confirmed. Never claim a movement or calibration succeeded without verification.

## Current engineering goals
- Confirm positive/negative pan direction against physical camera motion and the UI preview.
- Establish a reliable low-speed movement test away from the +150° endpoint.
- Measure response delay and stopping distance at conservative speeds.
- Add/validate acceleration ramping and deceleration/damping only after baseline measurements.
- Set operational margins and a clear emergency stop behavior.
- Keep a dated test log with command, initial position, duration/speed, final position, visual observation, and anomalies.

## Guidance when asked to operate Pixi
Before a motion command, check fresh position and confirm the requested direction moves away from the relevant endpoint. Prefer a small, short, supervised test if direction or dynamics are not calibrated. After motion, stop and obtain fresh position readback. If the requested motion cannot be safely verified, explain the exact blocker rather than guessing.
