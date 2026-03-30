from __future__ import annotations

import argparse
import json
import os
import sys
import zipfile
from pathlib import Path


def _project_root() -> Path:
    # tools/extract_pages_zip.py -> project root
    return Path(__file__).resolve().parents[1]


def _enable_local_pdftext_imports() -> None:
    pass


def _parse_pages_spec(spec: str) -> list[int]:
    """Parse a simple pages spec like: "1", "1-3", "1-3,5,8-10".

    Returns 0-based page indices. Validation against the actual PDF page_count is
    done inside the extractor.
    """

    spec = (spec or "").strip()
    if not spec:
        return []

    out: list[int] = []
    seen: set[int] = set()

    parts = [p.strip() for p in spec.split(",") if p.strip()]
    for part in parts:
        if "-" in part:
            left, right = part.split("-", 1)
            left = left.strip()
            right = right.strip()
            if not left or not right:
                raise ValueError(f"Invalid page range: {part}")
            start = int(left)
            end = int(right)
            if start <= 0 or end <= 0:
                raise ValueError("Page numbers are 1-based")
            if start > end:
                raise ValueError(f"Invalid page range (start > end): {part}")
            for p in range(start, end + 1):
                idx = p - 1
                if idx in seen:
                    continue
                seen.add(idx)
                out.append(idx)
        else:
            p = int(part)
            if p <= 0:
                raise ValueError("Page numbers are 1-based")
            idx = p - 1
            if idx in seen:
                continue
            seen.add(idx)
            out.append(idx)

    return out


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Extract PDF text per page and write a ZIP with page_0001.txt, page_0002.txt, ..."
    )
    parser.add_argument("--pdf", required=True, help="Path to the input PDF")
    parser.add_argument("--out_zip", required=True, help="Path to the output ZIP")
    parser.add_argument(
        "--request_id",
        required=False,
        default=None,
        help="Optional request id (propagated into debug.json)",
    )
    parser.add_argument(
        "--sort", action="store_true", help="Attempt to sort by reading order"
    )
    parser.add_argument("--keep_hyphens", action="store_true", help="Keep hyphens")
    parser.add_argument(
        "--text_engine",
        default=os.getenv("TEXT_ENGINE", "auto"),
        help="Text extraction engine: auto | calibre (ebook-convert) (default: TEXT_ENGINE or auto)",
    )
    parser.add_argument(
        "--keep_furigana",
        action="store_true",
        help="Keep furigana (by default we try to drop it in layout-aware extraction)",
    )
    parser.add_argument(
        "--ocr_engine",
        default="paddleocr",
        help="OCR engine for scanned/image PDFs (paddleocr only)",
    )
    parser.add_argument(
        "--ocr_lang",
        default=os.getenv("OCR_LANG", "jpn+eng"),
        help="Tesseract OCR language (default: jpn+eng). Can also be set via OCR_LANG env var.",
    )
    parser.add_argument(
        "--progress_jsonl",
        action="store_true",
        help="Emit JSON progress events to stdout (one JSON per line)",
    )
    parser.add_argument(
        "--pages",
        default=None,
        help='Optional pages spec like "1-3,5" (1-based). If omitted, extracts all pages.',
    )
    parser.add_argument(
        "--stop_file",
        default=None,
        help="If this file exists, extractor stops gracefully after finishing the current page.",
    )

    args = parser.parse_args()

    pdf_path = Path(args.pdf)
    out_zip = Path(args.out_zip)
    out_zip.parent.mkdir(parents=True, exist_ok=True)

    _enable_local_pdftext_imports()

    try:
        project_root = str(_project_root())
        sys.path.insert(0, project_root)

        from tools.fallback_extraction import (  # type: ignore
            debug_json_bytes,
            extract_pdf_with_fallback,
        )

        def on_progress(evt):
            try:
                print(json.dumps(evt, ensure_ascii=False), flush=True)
            except Exception:
                # Never fail extraction because of progress printing.
                pass

        page_indices = None
        if args.pages:
            parsed = _parse_pages_spec(str(args.pages))
            page_indices = parsed if parsed else None

        page_texts, debug_obj = extract_pdf_with_fallback(
            project_root,
            str(pdf_path),
            request_id=args.request_id,
            sort=bool(args.sort),
            keep_hyphens=bool(args.keep_hyphens),
            drop_furigana=not bool(args.keep_furigana),
            text_engine=str(args.text_engine),
            ocr_engine=str(args.ocr_engine),
            ocr_lang=str(args.ocr_lang),
            page_indices=page_indices,
            stop_file=str(args.stop_file) if args.stop_file else None,
            on_progress=on_progress if bool(args.progress_jsonl) else None,
        )

        with zipfile.ZipFile(out_zip, mode="w", compression=zipfile.ZIP_DEFLATED) as zf:
            for page_index, text in page_texts:
                zf.writestr(f"page_{page_index + 1:04d}.txt", text)
            zf.writestr("debug.json", debug_json_bytes(debug_obj))

        return 0
    except Exception as e:
        print(f"Extraction failed: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
