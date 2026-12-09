# PIXY Control — baseline snapshot

Captured from PC Z on 2026-12-09, from local project `/home/o/src/pixy-control`, branch `vulgar-mode-test`, based on upstream commit `ea7e6bdef20fd07fd0cf69ef1112b41f26d0fa4e` (version 0.2.0). This is a source snapshot of the working tree, including the staged and unstaged changes present at capture time.

Validation on Z: `npm test` passed (12 Node tests and 15 Python tests). `git diff --check` passed.

## Deliberately not included

- `node_modules/`, `release/`, and `.git/`: generated/dependency/local Git data.
- `room-capture/`: local room imagery; excluded from the GitHub copy.
- Binary model and image assets are not mirrored in this text-source snapshot. The two large vendor models remain on Z and are identified below by size and checksum. The model binaries and UI image assets must be copied from Z before this GitHub snapshot is a fully self-contained build.

## Large vendor model fingerprints

- `src/vendor/gesture_recognizer.task`: 8,373,440 bytes; SHA-256 `97952348cf6a6a4915c2ea1496b4b37ebabc50cbbf80571435643c455f2b0482`
- `src/vendor/nemo_en_titanet_small.onnx`: 40,257,283 bytes; SHA-256 `ad4a1802485d8b34c722d2a9d04249662f2ece5d28a7a039063ca22f515a789e`

This branch is a baseline for future work; do not merge into the existing `PIXY` project root without reviewing the folder boundary. All Pixy Control files are under `pixy-control/`.
