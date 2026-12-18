# OCR module

The first cloud prototype uses PaddleOCR as a baseline; it is not trained specifically for Fi comic annotations yet.

## Contract

Input: Russian-translated page image and OCR configuration.
Output: recognized text, OCR confidence, bounding boxes in processed-page coordinates, language, numeric-token metadata, provisional reading order and review status.

## Current prototype

Use `Training/GoogleColab/Fi_OCR_Lab.ipynb`. The test language is Russian; occasional English text and numeric characters are also expected. Very tall images are processed in overlapping vertical strips. Detected text-line coordinates are mapped back to the processed full-page image.

The Colab install cell removes the conflicting preinstalled CPU PaddlePaddle and LangChain packages, installs the CUDA 12.6 GPU build `paddlepaddle-gpu==3.3.0`, then installs the pinned `paddleocr==3.8.0` / `paddlex==3.8.0` pair. It no longer uninstalls the GPU build or uses `--upgrade` on every run, so matching installed packages are reused. `PADDLE_PDX_EAGER_INIT=0` is set in the install cell before any Paddle imports and again at the start of the imports cell. Before importing PaddleOCR, the notebook applies a narrow idempotence guard to PaddleX's initializer: it calls `repo_manager.initialize()` only when `repo_manager.is_initialized()` is false. This prevents the exact duplicate-initialization exception without changing OCR inference behavior. The effective environment value is printed for diagnosis. Restart the Colab runtime once after the first installation. OCR is explicitly configured for `gpu:0` (T4).

**Every detected OCR text block is retained.** The notebook does not discard text based on whether it appears inside a speech bubble, below an illustration, or in a comment-like region. Strongly overlapping blocks with matching normalized text are marked `possible_duplicate: true`; neither block is deleted automatically. Each block starts with `region_type: "unknown"` and `narration_decision: "undetermined"`; it is marked `needs_review: true` until reviewed. This protects story comments, narration and other non-bubble story text from premature filtering.

The schema supports region labels such as dialogue/thought bubbles, narration boxes, system windows, story comments, illustration text, page interface and advertisements. These labels are annotation categories, not automatic classifications yet.

Numeric strings are extracted separately into `numeric_tokens`. Blocks containing numbers require human verification. OCR may still miss or misread small digits; regex extraction cannot recover characters that OCR failed to recognize.

## Reading order

Current order is a provisional geometric sort: top-to-bottom, then left-to-right. It is not a reliable panel-aware reading order for every page layout. The page metadata explicitly marks it as provisional. Human verification is required before treating it as ground truth.

## Known limitations

- OCR boxes are text-line regions, not speech-bubble or panel segmentation.
- No semantic classifier currently distinguishes story comments from ordinary website comments, interface or advertisements.
- Unknown regions are retained rather than automatically excluded.
- OCR may read artwork, sound effects or overlapping text incorrectly.
- Small, stylized or low-contrast digits can be missed or confused.
- Bubble boundaries, panel grouping and speaker identity are not detected by this baseline.
- Complex panel layouts can invalidate simple top-to-bottom reading order.

## Small-text and digit test

The Colab notebook now exposes `UPSCALE_FACTOR` (default `1.5`). Each vertical strip is enlarged with cubic interpolation before OCR; detected coordinates are divided by the same factor so exported boxes remain in processed-page coordinates. Set the value to `1.0` to run the baseline without enlargement.

For a fair comparison, run the same source image twice (first `1.0`, then `1.5`) and compare block count, numeric strings, confidence and visually checked small text. Upscaling is an experiment, not a guaranteed accuracy improvement; it can also increase runtime and false detections. No OCR block is removed by this change.
