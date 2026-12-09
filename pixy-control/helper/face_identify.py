#!/usr/bin/env python3
"""Identifica quem esta na foto usando os rostos ja cadastrados do Pixi Reader.

Uso: face_identify.py /caminho/foto.jpg
Saida: uma linha JSON {"ok":true,"name":"Omer","score":0.83,"faces":1,"people":[...]}
"""
import sys
import json
import os
import pathlib

import cv2
import numpy as np

ROOT = pathlib.Path.home() / "pixel"
# Nomes técnicos do banco -> como o PIXY chama a pessoa.
DISPLAY = {"o": "Omer", "omer": "Omer", "brian": "Brian"}

# Conservative matching: a face must be both sufficiently similar and clearly
# closer to one enrolled person than to the other. Bad lighting / a partial face
# then becomes "stranger", not a confident false match for an enrolled name.
MIN_FACE_SCORE = float(os.environ.get("PIXY_FACE_MIN_SCORE", "0.55"))
MIN_FACE_MARGIN = float(os.environ.get("PIXY_FACE_MIN_MARGIN", "0.03"))


def display_name(raw):
    return DISPLAY.get(str(raw).strip().lower(), str(raw))


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "missing image path"}))
        return
    img = cv2.imread(sys.argv[1])
    if img is None:
        print(json.dumps({"ok": False, "error": "cannot read image"}))
        return
    det = cv2.FaceDetectorYN.create(
        str(ROOT / "yunet.onnx"), "", (img.shape[1], img.shape[0]), 0.7, 0.3, 5000
    )
    rec = cv2.FaceRecognizerSF.create(str(ROOT / "sface.onnx"), "")
    _, faces = det.detect(img)
    if faces is None or not len(faces):
        print(json.dumps({"ok": True, "name": None, "score": 0.0, "faces": 0, "people": []}))
        return
    db = dict(np.load(ROOT / "faces.npz")) if (ROOT / "faces.npz").exists() else {}
    people = []
    for face in faces:
        best, score = "stranger", 0.0
        if db:
            feat = rec.feature(rec.alignCrop(img, face)).flatten()
            norm = np.linalg.norm(feat)
            if norm:
                feat = feat / norm
            candidates = []
            for name, ref in db.items():
                ref = np.asarray(ref).flatten()
                ref_norm = np.linalg.norm(ref)
                similarity = float(feat @ (ref / ref_norm)) if ref_norm else 0.0
                candidates.append((name, similarity))
            candidates.sort(key=lambda item: item[1], reverse=True)
            if candidates:
                best, score = candidates[0]
                runner_up = candidates[1][1] if len(candidates) > 1 else 0.0
                if score < MIN_FACE_SCORE or score - runner_up < MIN_FACE_MARGIN:
                    best = "stranger"
        people.append({"name": display_name(best) if best != "stranger" else best, "score": round(score, 3)})
    people.sort(key=lambda p: p["score"], reverse=True)
    known = [p for p in people if p["name"] != "stranger"]
    top = known[0] if known else people[0] if people else {"name": None, "score": 0.0}
    print(
        json.dumps(
            {
                "ok": True,
                "name": top["name"],
                "score": top["score"],
                "faces": int(len(faces)),
                "people": people,
            }
        )
    )


if __name__ == "__main__":
    main()
