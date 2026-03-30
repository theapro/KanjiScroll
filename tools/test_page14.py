from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path


def _project_root() -> Path:
    # tools/test_page14.py -> project root
    return Path(__file__).resolve().parents[1]


def _enable_local_imports() -> None:
    root = _project_root()
    sys.path.insert(0, str(root))

    pdftext_project_root = root / "pdftext"
    if pdftext_project_root.exists():
        sys.path.insert(0, str(pdftext_project_root))


def _apply_hardware_env(hardware: str) -> None:
    hw = (hardware or "").strip().lower()
    if hw in {"gpu", "cuda"}:
        os.environ["OCR_HARDWARE"] = "gpu"
        os.environ["PADDLEOCR_USE_GPU"] = "1"
        os.environ["PADDLEOCR_ENABLE_MKLDNN"] = "1"
        os.environ["PADDLEOCR_PRECISION"] = "fp16"
        os.environ.setdefault("PADDLEOCR_GPU_MEM_MB", "2000")
        os.environ.setdefault("PADDLEOCR_REC_BATCH_NUM", "10")
        return

    os.environ["OCR_HARDWARE"] = "cpu"
    os.environ["PADDLEOCR_USE_GPU"] = "0"
    os.environ["PADDLEOCR_ENABLE_MKLDNN"] = "0"
    os.environ["PADDLEOCR_PRECISION"] = "fp32"


def test_page_14(
    pdf_path: str,
    *,
    ocr_engine: str = "paddleocr",
    ocr_lang: str = "jpn+eng",
    text_engine: str = "auto",
    sort: bool = False,
    keep_hyphens: bool = False,
    drop_furigana: bool = True,
) -> tuple[str, dict[str, object]]:
    """Extract only page 14 (page_index=13) and return (text, debug_obj)."""

    from tools.fallback_extraction import extract_pdf_with_fallback  # type: ignore

    pages, debug_obj = extract_pdf_with_fallback(
        str(_project_root()),
        str(pdf_path),
        request_id="test-page14",
        sort=bool(sort),
        keep_hyphens=bool(keep_hyphens),
        drop_furigana=bool(drop_furigana),
        text_engine=str(text_engine),
        ocr_engine=str(ocr_engine),
        ocr_lang=str(ocr_lang),
        page_indices=[13],
    )

    text = pages[0][1] if pages else ""
    return text, debug_obj


def main() -> int:
    parser = argparse.ArgumentParser(description="Test OCR/text extraction on page 14")
    parser.add_argument("--pdf", required=True, help="Path to input PDF")
    parser.add_argument(
        "--hardware",
        default="gpu",
        choices=["gpu", "cpu"],
        help="Hardware acceleration choice (default: gpu)",
    )
    parser.add_argument(
        "--ocr_engine",
        default=os.getenv("OCR_ENGINE", "paddleocr"),
        help="OCR engine: tesseract | easyocr | paddleocr | ocrmypdf",
    )
    parser.add_argument(
        "--ocr_lang",
        default=os.getenv("OCR_LANG", "jpn+eng"),
        help="OCR language (default: jpn+eng)",
    )
    parser.add_argument(
        "--text_engine",
        default=os.getenv("TEXT_ENGINE", "auto"),
        help="Text engine: auto | calibre (default: auto)",
    )
    parser.add_argument("--out_dir", default=".", help="Output directory")
    parser.add_argument(
        "--sort", action="store_true", help="Attempt reading-order sort"
    )
    parser.add_argument("--keep_hyphens", action="store_true", help="Keep hyphens")
    parser.add_argument(
        "--keep_furigana",
        action="store_true",
        help="Keep furigana (default: try to drop)",
    )

    args = parser.parse_args()

    _enable_local_imports()
    _apply_hardware_env(str(args.hardware))

    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    text, debug_obj = test_page_14(
        str(args.pdf),
        ocr_engine=str(args.ocr_engine),
        ocr_lang=str(args.ocr_lang),
        text_engine=str(args.text_engine),
        sort=bool(args.sort),
        keep_hyphens=bool(args.keep_hyphens),
        drop_furigana=not bool(args.keep_furigana),
    )

    (out_dir / "page_0014.txt").write_text(text, encoding="utf-8", errors="replace")
    (out_dir / "debug.json").write_text(
        json.dumps(debug_obj, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
        errors="replace",
    )

    # Short summary for terminal use.
    pages = debug_obj.get("pages") if isinstance(debug_obj, dict) else None
    sel = None
    if isinstance(pages, list) and pages:
        first = pages[0]
        if isinstance(first, dict):
            sel = first.get("selected_method")

    print(
        f"Wrote: {out_dir / 'page_0014.txt'} (len={len(text)})\n"
        f"Wrote: {out_dir / 'debug.json'}\n" + (f"selected_method={sel}" if sel else "")
    )

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
