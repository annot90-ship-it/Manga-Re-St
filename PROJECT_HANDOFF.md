# PROJECT HANDOFF — Manga-Re-St / Fi OCR transfer

## Current target
- Repository: annot90-ship-it/Manga-Re-St
- Branch: main
- OCR source: annot90-ship-it/Fi, branch main
- Source prototype: Training/GoogleColab/Fi_OCR_Lab.ipynb

## Completed in this stage
Transferred the original Fi OCR Lab notebook into the target repository without changing its contents, and copied its OCR documentation.

## Commits
1. `ed6d6bab06aa98701c8c6799b0f58d4713d06847` — Import Fi OCR prototype notebook unchanged.
2. `3a7d03a22dc38061f6bb8a7a32b575d444de028f` — Add Fi OCR prototype documentation.

## Exact change summary
- Added `AI/OCR/Fi_OCR_Lab.ipynb` (copied byte-for-byte from Fi source notebook).
- Added `AI/OCR/README.md` (copied from Fi source repository).
- No existing application code, OCR pipeline, UI, queue, TTS, or build configuration was changed.

## Prototype scope and limitations
The notebook uses PaddleOCR 3.8 / PaddlePaddle 3.3, Russian OCR, overlapping vertical strips (1400 px height / 160 px overlap), max width 1800 px, 1.5x upscale, coordinate restoration, duplicate-overlap marking, and provisional top-to-bottom / left-to-right ordering.
It does NOT implement speech-vs-narration classification, speech-bubble segmentation, speaker identification, or final reading-order reasoning. These must not be represented as existing features.
The original notebook is configured for Google Colab GPU (T4). It is not yet a Windows desktop runtime and its Python dependencies/model weights are not bundled into the installer.

## Verification status
- Confirmed source notebook and README were fetched from Fi main.
- Confirmed both files were committed to Manga-Re-St main.
- No Windows build, OCR runtime test, installer build, or end-to-end application test has been run in this stage.

## Remaining blocker
Manga-Re-St is an Electron/TypeScript application whose current OCR engine is Tesseract.js. The Fi prototype is Python/PaddleOCR and requires a compatible Windows CPU runtime plus model assets and packaging. Directly copying the notebook does not connect it to the existing reader.

## Exact next step
Validate a Windows x64 CPU installation of PaddlePaddle 3.3 + PaddleOCR 3.8 and model download/cache behavior. If that passes, create a packaged local OCR sidecar and connect it through the existing server/OCR call path with minimal changes, preserving all current reader, queue, and TTS behavior. Then run Windows CI and verify the produced NSIS installer before calling the transfer complete.
