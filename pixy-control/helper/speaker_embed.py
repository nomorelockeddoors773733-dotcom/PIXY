#!/usr/bin/env python3
"""Calcula um embedding de voz (sherpa-onnx + NeMo Titanet small, 16 kHz mono).

Uso: speaker_embed.py /caminho/audio.webm
Saida: uma linha JSON {"ok":true,"embedding":[...],"seconds":5.9}
"""
import sys
import json
import subprocess
import tempfile
import wave
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
MODEL = HERE.parent / "src" / "vendor" / "nemo_en_titanet_small.onnx"
PYTHON_VENV = Path.home() / ".venvs" / "speaker-id"  # referência; o chamador usa o python dele


def read_wav(path):
    with wave.open(str(path), "rb") as w:
        frames = w.readframes(w.getnframes())
        sr = w.getframerate()
    audio = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
    return audio, sr


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "missing audio path"}))
        return
    src = sys.argv[1]
    if not MODEL.is_file():
        print(json.dumps({"ok": False, "error": "speaker model not found"}))
        return
    with tempfile.NamedTemporaryFile(suffix=".wav") as tmp:
        conv = subprocess.run(
            ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", src,
             "-vn", "-ac", "1", "-ar", "16000", "-sample_fmt", "s16", tmp.name],
            capture_output=True, timeout=60,
        )
        if conv.returncode != 0:
            print(json.dumps({"ok": False, "error": conv.stderr.decode("utf-8", "replace")[-300:]}))
            return
        audio, sr = read_wav(tmp.name)
    seconds = round(len(audio) / sr, 2) if sr else 0.0
    if len(audio) < sr:  # menos de 1 s: não dá
        print(json.dumps({"ok": True, "embedding": None, "seconds": seconds, "reason": "too short"}))
        return
    import sherpa_onnx

    cfg = sherpa_onnx.SpeakerEmbeddingExtractorConfig(
        model=str(MODEL), num_threads=1, provider="cpu"
    )
    extractor = sherpa_onnx.SpeakerEmbeddingExtractor(cfg)
    stream = extractor.create_stream()
    stream.accept_waveform(sr, audio)
    stream.input_finished()
    if not extractor.is_ready(stream):
        print(json.dumps({"ok": True, "embedding": None, "seconds": seconds, "reason": "not ready"}))
        return
    emb = np.array(extractor.compute(stream), dtype=np.float32)
    norm = np.linalg.norm(emb)
    if norm:
        emb = emb / norm
    print(json.dumps({"ok": True, "embedding": emb.tolist(), "seconds": seconds}))


if __name__ == "__main__":
    main()
