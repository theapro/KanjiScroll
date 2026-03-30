from __future__ import annotations

from collections import Counter
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from statistics import median
from typing import Any, Callable, Dict, List, Optional, Tuple

_JAPANESE_CHAR_RE = re.compile(r"[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF]")
_KANA_RE = re.compile(r"[\u3040-\u309F\u30A0-\u30FF]")
_CID_RE = re.compile(r"cid:\d+", re.IGNORECASE)


def _now_ms() -> int:
    return int(time.perf_counter() * 1000)


def _strip_control(text: str) -> str:
    # Keep newlines/tabs; drop other control chars.
    return "".join(ch for ch in text if ch in "\n\t" or ord(ch) >= 32)


def normalize_text(text: str) -> str:
    text = text or ""
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    text = _strip_control(text)
    return text.strip()


def _join_spaced_japanese_chars(text: str) -> str:
    if not text:
        return text

    # Remove single/double spaces between Japanese characters (do not cross
    # newlines). Keep tabs and larger runs of spaces to preserve table/layout.
    return re.sub(
        r"(?<=[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF])[ ]{1,2}(?=[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF])",
        "",
        text,
    )


def contains_japanese(text: str) -> bool:
    return bool(_JAPANESE_CHAR_RE.search(text))


def kana_ratio(text: str) -> float:
    compact = re.sub(r"\s+", "", text)
    if not compact:
        return 0.0
    kana = len(_KANA_RE.findall(compact))
    return kana / len(compact)


def looks_garbled_text(text: str) -> bool:
    """Detect common 'bad text mapping' output that looks like random Latin/symbols.

    This is intentionally conservative to avoid misclassifying normal Latin text.
    """

    text = normalize_text(text)
    if not text:
        return False

    compact = re.sub(r"\s+", "", text)
    if len(compact) < 100:
        return False

    if contains_japanese(compact):
        return False

    # Skip pages that are mostly numeric/tabular — those can be legitimate.
    letter_chars = [ch for ch in compact if ch.isalpha()]
    letters = len(letter_chars)
    if letters / max(1, len(compact)) < 0.45:
        return False

    lower_ratio = sum(1 for ch in letter_chars if ch.islower()) / max(1, letters)

    tokens = [t for t in re.split(r"\s+", text) if t]
    if len(tokens) < 12:
        return False

    tokens_3 = [t for t in tokens if len(t) >= 3]
    if tokens_3:
        top_first_ratio = Counter(t[0] for t in tokens_3).most_common(1)[0][1] / len(
            tokens_3
        )
    else:
        top_first_ratio = 0.0

    suspicious = 0
    for tok in tokens:
        if len(tok) <= 2:
            continue
        has_alpha = any(ch.isalpha() for ch in tok)
        has_digit = any(ch.isdigit() for ch in tok)
        has_other = any((not ch.isalnum()) for ch in tok)
        if has_other or (has_alpha and has_digit):
            suspicious += 1

    suspicious_ratio = suspicious / max(1, len(tokens))
    top_char_freq = Counter(compact).most_common(1)[0][1] / max(1, len(compact))

    if top_first_ratio > 0.55 and top_char_freq > 0.12 and lower_ratio < 0.35:
        return True
    if suspicious_ratio > 0.45:
        return True
    if suspicious_ratio > 0.30 and top_char_freq > 0.10 and lower_ratio < 0.35:
        return True
    return False


def is_useful_text(text: str) -> bool:
    text = normalize_text(text)
    if not text:
        return False

    compact = re.sub(r"\s+", "", text)
    if not compact:
        return False

    # Common broken-mapping artifact.
    if _CID_RE.search(compact):
        return False

    # Too many replacement/control artifacts usually means broken mapping.
    bad = compact.count("\ufffd") + compact.count("\x00")
    if bad / max(1, len(compact)) > 0.02:
        return False

    # If it contains Japanese characters, accept even if short.
    if contains_japanese(compact):
        return True

    # Reject common garbled-text patterns (helps force OCR on broken encodings).
    if looks_garbled_text(text):
        return False

    # Otherwise require some minimum signal.
    return len(compact) >= 20


def _score_text(text: str) -> int:
    """Heuristic scoring to pick the best candidate output when multiple methods succeed."""
    text = normalize_text(text)
    if not text:
        return 0

    compact = re.sub(r"\s+", "", text)
    if not compact:
        return 0

    han = sum(1 for ch in compact if "\u4e00" <= ch <= "\u9fff")
    kana = sum(1 for ch in compact if "\u3040" <= ch <= "\u30ff")
    bad = compact.count("\ufffd") + compact.count("\x00")
    # Prefer more content and more kanji; penalize obvious bad mapping.
    return len(compact) + (han * 12) - (kana * 1) - (bad * 200)


@dataclass
class AttemptDebug:
    method: str
    ok: bool
    text_len: int
    duration_ms: int
    error: Optional[str] = None
    note: Optional[str] = None


@dataclass
class PageDebug:
    page_index: int
    selected_method: Optional[str]
    final_text_len: int
    attempts: List[AttemptDebug] = field(default_factory=list)


@dataclass
class ExtractionDebug:
    request_id: Optional[str]
    pdf_name: str
    page_count: int
    drop_furigana: bool
    requested_ocr_engine: str
    ocr_engine: str
    requested_ocr_lang: str
    ocr_lang: str
    requested_text_engine: str
    text_engine: str
    ebook_convert_cmd: Optional[str]
    ebook_convert_ready: Optional[bool]
    ebook_convert_error: Optional[str]
    tesseract_cmd: Optional[str]
    tesseract_languages: Optional[List[str]]
    pages: List[PageDebug]
    total_duration_ms: int
    python: str
    selected_page_count: Optional[int] = None
    selected_pages: Optional[List[int]] = None
    stopped: Optional[bool] = None
    ocrmypdf_ran: Optional[bool] = None
    ocrmypdf_ok: Optional[bool] = None
    ocrmypdf_duration_ms: Optional[int] = None
    ocrmypdf_error: Optional[str] = None


def _safe_err(e: Exception) -> str:
    return f"{type(e).__name__}: {e}"


def _enable_local_pdftext_imports(project_root: str) -> None:
    pdftext_project_root = os.path.join(project_root, "pdftext")
    if os.path.isdir(pdftext_project_root):
        sys.path.insert(0, pdftext_project_root)


def _fitz_open(pdf_path: str):
    import fitz  # PyMuPDF

    return fitz.open(pdf_path)


def _plumber_open(pdf_path: str):
    import pdfplumber

    return pdfplumber.open(pdf_path)


def _try_pdfplumber_text(plumber_pdf, page_index: int) -> str:
    try:
        page = plumber_pdf.pages[page_index]
        text = page.extract_text() or ""
        return normalize_text(text)
    except Exception:
        return ""


def _try_fitz_text(fitz_doc, page_index: int) -> str:
    try:
        page = fitz_doc.load_page(page_index)
        text = page.get_text("text") or ""
        return normalize_text(text)
    except Exception:
        return ""


def _fitz_has_text_layer(fitz_doc, page_index: int) -> bool:
    try:
        page = fitz_doc.load_page(page_index)
        d = page.get_text("dict")
        for block in d.get("blocks", []):
            if block.get("type") != 0:
                continue
            for line in block.get("lines", []):
                for span in line.get("spans", []):
                    if normalize_text(span.get("text", "")):
                        return True
        return False
    except Exception:
        return False


def _layout_text_from_fitz(
    fitz_doc,
    page_index: int,
    *,
    drop_furigana: bool,
) -> str:
    page = fitz_doc.load_page(page_index)
    d = page.get_text("dict")

    spans: List[Dict[str, Any]] = []
    for block in d.get("blocks", []):
        if block.get("type") != 0:
            continue
        for line in block.get("lines", []):
            for span in line.get("spans", []):
                text = normalize_text(span.get("text", ""))
                if not text:
                    continue
                bbox = span.get("bbox")
                if not bbox or len(bbox) != 4:
                    continue
                spans.append(
                    {
                        "text": text,
                        "size": float(span.get("size") or 0.0),
                        "x0": float(bbox[0]),
                        "y0": float(bbox[1]),
                        "x1": float(bbox[2]),
                        "y1": float(bbox[3]),
                    }
                )

    if not spans:
        return ""

    sizes = [s["size"] for s in spans if s["size"] > 0]
    page_median = median(sizes) if sizes else 0.0

    # Group spans into lines using a tolerance based on font size.
    tol = max(2.0, page_median * 0.35) if page_median else 3.0
    lines: Dict[int, List[Dict[str, Any]]] = {}
    for s in spans:
        y_center = (s["y0"] + s["y1"]) / 2
        key = int(round(y_center / tol))
        lines.setdefault(key, []).append(s)

    ordered_lines: List[Tuple[float, str]] = []
    for _, line_spans in lines.items():
        line_spans.sort(key=lambda x: x["x0"])
        line_max = max((sp["size"] for sp in line_spans), default=0.0)

        # Drop entire line if it looks like furigana-only.
        if drop_furigana and page_median and line_max and line_max < page_median * 0.75:
            joined = "".join(sp["text"] for sp in line_spans)
            if kana_ratio(joined) > 0.6:
                continue

        kept: List[str] = []
        for sp in line_spans:
            if (
                drop_furigana
                and line_max
                and sp["size"] < line_max * 0.7
                and kana_ratio(sp["text"]) > 0.8
            ):
                continue
            kept.append(sp["text"])

        line_text = normalize_text("".join(kept))
        if not line_text:
            continue
        y0 = min(sp["y0"] for sp in line_spans)
        ordered_lines.append((y0, line_text))

    ordered_lines.sort(key=lambda x: x[0])
    return "\n".join(t for _, t in ordered_lines).strip()


def _layout_text_from_pdfplumber(
    plumber_pdf,
    page_index: int,
    *,
    drop_furigana: bool,
) -> str:
    try:
        page = plumber_pdf.pages[page_index]
        words = page.extract_words(extra_attrs=["size"])  # type: ignore[arg-type]
        if not words:
            return ""

        sizes = [
            float(w.get("size") or 0.0)
            for w in words
            if float(w.get("size") or 0.0) > 0
        ]
        page_median = median(sizes) if sizes else 0.0
        tol = max(2.0, page_median * 0.35) if page_median else 3.0

        lines: Dict[int, List[Dict[str, Any]]] = {}
        for w in words:
            text = normalize_text(w.get("text") or "")
            if not text:
                continue
            top = float(w.get("top") or 0.0)
            key = int(round(top / tol))
            lines.setdefault(key, []).append(w)

        ordered_lines: List[Tuple[float, str]] = []
        for _, line_words in lines.items():
            line_words.sort(key=lambda x: float(x.get("x0") or 0.0))
            line_sizes = [float(w.get("size") or 0.0) for w in line_words]
            line_max = max(line_sizes) if line_sizes else 0.0

            if (
                drop_furigana
                and page_median
                and line_max
                and line_max < page_median * 0.75
            ):
                joined = "".join(
                    normalize_text(w.get("text") or "") for w in line_words
                )
                if kana_ratio(joined) > 0.6:
                    continue

            kept: List[str] = []
            for w in line_words:
                t = normalize_text(w.get("text") or "")
                size = float(w.get("size") or 0.0)
                if (
                    drop_furigana
                    and line_max
                    and size < line_max * 0.7
                    and kana_ratio(t) > 0.8
                ):
                    continue
                kept.append(t)

            line_text = normalize_text("".join(kept))
            if not line_text:
                continue
            y = min(float(w.get("top") or 0.0) for w in line_words)
            ordered_lines.append((y, line_text))

        ordered_lines.sort(key=lambda x: x[0])
        return "\n".join(t for _, t in ordered_lines).strip()
    except Exception:
        return ""


def _try_pdftext_paginated(
    project_root: str,
    pdf_path: str,
    *,
    sort: bool,
    keep_hyphens: bool,
) -> Optional[List[str]]:
    try:
        _enable_local_pdftext_imports(project_root)
        from pdftext.extraction import paginated_plain_text_output  # type: ignore

        return paginated_plain_text_output(
            pdf_path,
            sort=sort,
            hyphens=keep_hyphens,
        )
    except Exception:
        return None


def _canonical_text_engine(engine: str) -> str:
    name = (engine or "").strip().lower()
    if name in {"", "auto", "default"}:
        return "auto"
    if name in {"calibre", "ebook-convert", "ebookconvert", "ebooktoanki"}:
        return "calibre"
    raise ValueError(
        f"Invalid text_engine: {engine!r}. Expected: auto | calibre (ebook-convert)"
    )


def _resolve_ebook_convert_cmd(
    project_root: str,
) -> Tuple[Optional[str], Optional[str]]:
    """Resolve the Calibre `ebook-convert` executable.

    Priority:
    1) EBOOK_CONVERT_CMD env var (path or command)
    2) `ebook-convert` on PATH (Calibre install)
    3) Best-effort: bundled stub inside EbookToAnki (may still be unusable)
    """

    ecmd = os.getenv("EBOOK_CONVERT_CMD")
    if ecmd:
        cleaned = ecmd.strip().strip('"')
        if os.path.isfile(cleaned):
            return cleaned, None
        resolved = shutil.which(cleaned)
        if resolved:
            return resolved, None
        return None, f"ebook-convert executable not found: EBOOK_CONVERT_CMD={cleaned}"

    resolved = shutil.which("ebook-convert")
    if resolved:
        return resolved, None

    # Repo-local best-effort (EbookToAnki). Note: many repos only ship a small stub.
    candidates: List[str] = []
    if sys.platform == "win32":
        candidates.extend(
            [
                os.path.join(
                    project_root, "EbookToAnki", "bin", "calibre", "ebook-convert.exe"
                ),
                os.path.join(project_root, "EbookToAnki", "bin", "ebook-convert.exe"),
            ]
        )
    else:
        candidates.extend(
            [
                os.path.join(
                    project_root, "EbookToAnki", "bin", "calibre", "ebook-convert"
                ),
                os.path.join(project_root, "EbookToAnki", "bin", "ebook-convert"),
            ]
        )

    for p in candidates:
        if os.path.isfile(p):
            return p, None

    return (
        None,
        "ebook-convert not found in PATH. Install Calibre (recommended) or set EBOOK_CONVERT_CMD.",
    )


def _probe_ebook_convert(
    ebook_convert_cmd: str, *, cwd: str
) -> Tuple[bool, Optional[str]]:
    """Return (ok, error_tail) for ebook-convert executable."""

    env = dict(os.environ)
    env["PYTHONIOENCODING"] = "utf-8"
    try:
        proc = subprocess.run(
            [ebook_convert_cmd, "--version"],
            cwd=cwd,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=20,
        )
        if proc.returncode == 0:
            return True, None

        combined = (proc.stdout or "") + ("\n" + proc.stderr if proc.stderr else "")
        tail = "\n".join(combined.strip().splitlines()[-20:]).strip()
        return False, tail or f"ebook-convert exited with code {proc.returncode}"
    except Exception as e:
        return False, _safe_err(e)


def _try_ebook_convert_page_text(
    project_root: str,
    fitz_doc,
    page_index: int,
    *,
    ebook_convert_cmd: str,
) -> Tuple[str, Optional[str]]:
    """Convert a single page PDF -> text using Calibre ebook-convert."""

    try:
        import fitz  # type: ignore

        env = dict(os.environ)
        env["PYTHONIOENCODING"] = "utf-8"

        with tempfile.TemporaryDirectory(prefix="kanjiscroll-ebook-convert-") as tmpdir:
            in_pdf = os.path.join(tmpdir, f"page_{page_index + 1:04d}.pdf")
            out_txt = os.path.join(tmpdir, f"page_{page_index + 1:04d}.txt")

            one = fitz.open()
            one.insert_pdf(fitz_doc, from_page=page_index, to_page=page_index)
            one.save(in_pdf)
            one.close()

            proc = subprocess.run(
                [ebook_convert_cmd, in_pdf, out_txt],
                cwd=project_root,
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                timeout=180,
            )

            if proc.returncode != 0:
                combined = (proc.stdout or "") + (
                    "\n" + proc.stderr if proc.stderr else ""
                )
                tail = "\n".join(combined.strip().splitlines()[-30:]).strip()
                return (
                    "",
                    tail or f"ebook-convert failed with exit code {proc.returncode}",
                )

            if not os.path.isfile(out_txt):
                return "", "ebook-convert did not produce an output .txt file"

            try:
                with open(out_txt, "r", encoding="utf-8", errors="replace") as f:
                    return normalize_text(f.read()), None
            except Exception as e:
                return "", _safe_err(e)
    except Exception as e:
        return "", _safe_err(e)


def _resolve_tesseract_cmd() -> Tuple[Optional[str], Optional[str]]:
    tcmd = os.getenv("TESSERACT_CMD")
    if tcmd:
        cleaned = tcmd.strip().strip('"')
        if os.path.isfile(cleaned):
            return cleaned, None
        resolved = shutil.which(cleaned)
        if resolved:
            return resolved, None
        return None, f"Tesseract executable not found: TESSERACT_CMD={cleaned}"

    resolved = shutil.which("tesseract")
    if resolved:
        return resolved, None

    return (
        None,
        "tesseract not found in PATH. Install Tesseract OCR or set TESSERACT_CMD.",
    )


def _tesseract_installed_languages(tesseract_cmd: str) -> Optional[List[str]]:
    try:
        import pytesseract

        pytesseract.pytesseract.tesseract_cmd = tesseract_cmd
        return pytesseract.get_languages(config="")
    except Exception:
        return None


def _split_ocr_langs(ocr_lang: str) -> List[str]:
    return [p.strip() for p in (ocr_lang or "").split("+") if p.strip()]


def _tesseract_ready_for_ocr_lang(
    ocr_lang: str,
) -> Tuple[bool, Optional[str], Optional[str], Optional[List[str]], str]:
    """Validate Tesseract availability and (when possible) language packs.

    Note: Tesseract may silently ignore missing languages if at least one loads.
    For Japanese OCR, we want a hard error when `jpn*` is requested but missing.
    """

    tesseract_cmd, err = _resolve_tesseract_cmd()
    if not tesseract_cmd:
        return False, err, None, None, ocr_lang

    installed = _tesseract_installed_languages(tesseract_cmd)
    if not installed:
        # If we can't detect languages, still allow OCR (best-effort).
        return True, None, tesseract_cmd, None, ocr_lang

    requested = _split_ocr_langs(ocr_lang)
    requested_jp = [l for l in requested if l.startswith("jpn")]
    if requested_jp:
        missing_jp = [l for l in requested_jp if l not in installed]
        if missing_jp:
            return (
                False,
                "Missing Japanese Tesseract language data: "
                + ", ".join(missing_jp)
                + ". Installed: "
                + ", ".join(installed)
                + ". Install jpn.traineddata (and optionally jpn_vert.traineddata) into tessdata.",
                tesseract_cmd,
                installed,
                ocr_lang,
            )

    # Avoid silently passing missing languages (Tesseract may ignore them).
    effective = "+".join([l for l in requested if l in installed]) or ocr_lang
    return True, None, tesseract_cmd, installed, effective


def _ocr_page_tesseract(
    fitz_doc,
    page_index: int,
    *,
    lang: str,
    tesseract_cmd: Optional[str],
    on_progress: Optional[Callable[[Dict[str, Any]], None]] = None,
    page_done: Optional[int] = None,
    page_count: Optional[int] = None,
) -> Tuple[str, Optional[str], Optional[str]]:
    try:
        import pytesseract

        if tesseract_cmd:
            pytesseract.pytesseract.tesseract_cmd = tesseract_cmd

        if on_progress is not None:
            try:
                on_progress(
                    {
                        "type": "stage",
                        "stage": "ocr_render_start",
                        "method": "ocr/tesseract",
                        "page_index": page_index,
                        "page_done": page_done,
                        "page_count": page_count,
                    }
                )
            except Exception:
                pass

        t_render0 = _now_ms()
        img = _render_page_image(fitz_doc, page_index)
        render_ms = _now_ms() - t_render0

        if on_progress is not None:
            try:
                on_progress(
                    {
                        "type": "stage",
                        "stage": "ocr_call_start",
                        "method": "ocr/tesseract",
                        "page_index": page_index,
                        "page_done": page_done,
                        "page_count": page_count,
                        "render_ms": int(render_ms),
                    }
                )
            except Exception:
                pass

        t_ocr0 = _now_ms()
        text = pytesseract.image_to_string(img, lang=lang)
        ocr_ms = _now_ms() - t_ocr0
        text = text.replace("\x0c", "")
        text = _join_spaced_japanese_chars(text)
        if on_progress is not None:
            try:
                on_progress(
                    {
                        "type": "stage",
                        "stage": "ocr_call_done",
                        "method": "ocr/tesseract",
                        "page_index": page_index,
                        "page_done": page_done,
                        "page_count": page_count,
                        "render_ms": int(render_ms),
                        "ocr_ms": int(ocr_ms),
                    }
                )
            except Exception:
                pass

        note = f"render_ms={int(render_ms)}; ocr_ms={int(ocr_ms)}"
        return normalize_text(text), None, note
    except Exception as e:
        return "", _safe_err(e), None


def _render_page_image(fitz_doc, page_index: int):
    import fitz  # type: ignore
    from PIL import Image

    # NOTE: Rendering enormous pixmaps is usually the #1 performance killer for OCR.
    # Keep the rendered width within a sane range for CPU inference.
    try:
        zoom = float(os.getenv("OCR_ZOOM", "2.0"))
    except Exception:
        zoom = 2.0
    if zoom <= 0:
        zoom = 2.0

    try:
        max_width = int(os.getenv("OCR_MAX_WIDTH", "1500"))
    except Exception:
        max_width = 1500
    if max_width <= 0:
        max_width = 0

    page = fitz_doc.load_page(page_index)

    if max_width:
        try:
            base_w = float(page.rect.width)
            if base_w > 1:
                zoom = min(zoom, float(max_width) / base_w)
        except Exception:
            pass

    mat = fitz.Matrix(zoom, zoom)
    pix = page.get_pixmap(matrix=mat, alpha=False)
    img = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)

    # Safety net: if a renderer bug/rounding still produces a huge image, downscale.
    if max_width and img.width > max_width:
        scale = float(max_width) / float(img.width)
        new_h = max(1, int(round(float(img.height) * scale)))
        resample = (
            Image.Resampling.LANCZOS if hasattr(Image, "Resampling") else Image.LANCZOS
        )
        img = img.resize((int(max_width), int(new_h)), resample=resample)

    return img


def _pages_arg_from_indices(page_indices: List[int]) -> Optional[str]:
    """Convert 0-based page indices to OCRmyPDF --pages spec (1-based)."""

    if not page_indices:
        return None

    pages = sorted({int(i) + 1 for i in page_indices if isinstance(i, int) and i >= 0})
    if not pages:
        return None

    ranges: List[str] = []
    start = pages[0]
    end = pages[0]
    for p in pages[1:]:
        if p == end + 1:
            end = p
            continue
        ranges.append(f"{start}-{end}" if start != end else f"{start}")
        start = end = p
    ranges.append(f"{start}-{end}" if start != end else f"{start}")
    return ",".join(ranges)


def _read_text_tail(path: Path, *, max_bytes: int = 24_000) -> str:
    try:
        data = path.read_bytes()
        if len(data) <= max_bytes:
            return data.decode("utf-8", errors="replace")
        tail = data[-max_bytes:]
        return "…\n" + tail.decode("utf-8", errors="replace")
    except Exception:
        return ""


def _build_ocrmypdf_cmd(
    project_root: str,
    *,
    input_pdf: str,
    output_pdf: str,
    ocr_lang: str,
    pages_arg: Optional[str],
    tesseract_cmd: Optional[str],
) -> Tuple[Optional[List[str]], Dict[str, str], Optional[str]]:
    env = dict(os.environ)
    env["PYTHONIOENCODING"] = "utf-8"

    # OCRmyPDF locates `tesseract` via PATH; if user configured TESSERACT_CMD,
    # ensure its directory is on PATH.
    if tesseract_cmd:
        tdir = os.path.dirname(tesseract_cmd)
        if tdir:
            env["PATH"] = tdir + os.pathsep + env.get("PATH", "")

    # Prefer installed module; fallback to local clone if present.
    try:
        import importlib.util

        spec = importlib.util.find_spec("ocrmypdf")
    except Exception:
        spec = None

    if spec is None:
        local_src = os.path.join(project_root, "OCRmyPDF", "src")
        if os.path.isdir(os.path.join(local_src, "ocrmypdf")):
            existing = env.get("PYTHONPATH", "")
            env["PYTHONPATH"] = local_src + (os.pathsep + existing if existing else "")
        else:
            return (
                None,
                env,
                "OCRmyPDF Python module not found. Install it into the repo root .venv, e.g.:\n\n"
                "  .\\.venv\\Scripts\\python.exe -m pip install ocrmypdf\n\n"
                "Or use the cloned repo:\n\n"
                "  .\\.venv\\Scripts\\python.exe -m pip install -e OCRmyPDF\n",
            )

    cmd: List[str] = [
        sys.executable,
        "-u",
        "-m",
        "ocrmypdf",
        "--output-type",
        "pdf",
        "--skip-text",
    ]
    if ocr_lang:
        cmd.extend(["-l", str(ocr_lang)])
    if pages_arg:
        cmd.extend(["--pages", str(pages_arg)])
    cmd.extend([str(input_pdf), str(output_pdf)])
    return cmd, env, None


def _run_ocrmypdf_preprocess(
    project_root: str,
    *,
    input_pdf: str,
    output_pdf: str,
    ocr_lang: str,
    pages_arg: Optional[str],
    tesseract_cmd: Optional[str],
    stop_file: Optional[str],
) -> Tuple[bool, int, int, Optional[str]]:
    """Run OCRmyPDF as a subprocess.

    Returns: (ok, exit_code, duration_ms, error_tail)
    """

    cmd, env, err = _build_ocrmypdf_cmd(
        project_root,
        input_pdf=input_pdf,
        output_pdf=output_pdf,
        ocr_lang=ocr_lang,
        pages_arg=pages_arg,
        tesseract_cmd=tesseract_cmd,
    )
    if cmd is None:
        return False, 127, 0, err

    t0 = _now_ms()
    with tempfile.TemporaryDirectory(prefix="kanjiscroll-ocrmypdf-") as tmpdir:
        stdout_path = Path(tmpdir) / "stdout.txt"
        stderr_path = Path(tmpdir) / "stderr.txt"
        with stdout_path.open(
            "w", encoding="utf-8", errors="replace"
        ) as out, stderr_path.open(
            "w", encoding="utf-8", errors="replace"
        ) as err_stream:
            proc = subprocess.Popen(
                cmd,
                cwd=project_root,
                env=env,
                stdout=out,
                stderr=err_stream,
            )

            while True:
                code = proc.poll()
                if code is not None:
                    duration = _now_ms() - t0
                    if code == 0 and os.path.isfile(output_pdf):
                        return True, 0, duration, None
                    return False, int(code), duration, _read_text_tail(stderr_path)

                if stop_file and os.path.isfile(stop_file):
                    try:
                        proc.terminate()
                    except Exception:
                        pass
                    try:
                        proc.wait(timeout=10)
                    except Exception:
                        try:
                            proc.kill()
                        except Exception:
                            pass
                    duration = _now_ms() - t0
                    return False, 130, duration, "Stopped"

                time.sleep(0.25)


def _canonical_ocr_engine(engine: str) -> str:
    name = (engine or "").strip().lower()
    if name in {"", "tesseract", "tess"}:
        return "tesseract"
    if name in {"easyocr", "easy"}:
        return "easyocr"
    if name in {"paddleocr", "paddle"}:
        return "paddleocr"
    if name in {"ocrmypdf", "ocrmy", "ocr-my-pdf"}:
        return "ocrmypdf"
    raise ValueError(
        f"Invalid ocr_engine: {engine!r}. Expected: tesseract | easyocr | paddleocr | ocrmypdf"
    )


def _ocr_page_multi_engine(
    fitz_doc,
    page_index: int,
    *,
    engine: str,
    drop_furigana: bool,
    on_progress: Optional[Callable[[Dict[str, Any]], None]] = None,
    page_done: Optional[int] = None,
    page_count: Optional[int] = None,
) -> Tuple[str, Optional[str], Optional[str]]:
    """OCR using EasyOCR or PaddleOCR (bbox-based furigana filtering)."""

    try:
        from tools.ocr_multi import (
            ensure_engine_available,
            extract_text,
            get_last_paddleocr_meta,
        )

        engine = _canonical_ocr_engine(engine)
        if engine == "tesseract":
            raise ValueError("_ocr_page_multi_engine does not support tesseract")

        method = f"ocr/{engine}"
        if on_progress is not None:
            try:
                on_progress(
                    {
                        "type": "stage",
                        "stage": "ocr_engine_ready_check",
                        "method": method,
                        "page_index": page_index,
                        "page_done": page_done,
                        "page_count": page_count,
                    }
                )
            except Exception:
                pass

        ensure_engine_available(engine)

        if on_progress is not None:
            try:
                on_progress(
                    {
                        "type": "stage",
                        "stage": "ocr_render_start",
                        "method": method,
                        "page_index": page_index,
                        "page_done": page_done,
                        "page_count": page_count,
                    }
                )
            except Exception:
                pass

        t_render0 = _now_ms()
        img = _render_page_image(fitz_doc, page_index)
        render_ms = _now_ms() - t_render0

        if on_progress is not None:
            try:
                on_progress(
                    {
                        "type": "stage",
                        "stage": "ocr_call_start",
                        "method": method,
                        "page_index": page_index,
                        "page_done": page_done,
                        "page_count": page_count,
                        "render_ms": int(render_ms),
                        "drop_furigana": bool(drop_furigana),
                    }
                )
            except Exception:
                pass

        t_ocr0 = _now_ms()
        text = extract_text(img, engine, drop_furigana=bool(drop_furigana))
        ocr_ms = _now_ms() - t_ocr0

        paddle_meta: Optional[Dict[str, Any]] = None
        paddle_note: Optional[str] = None
        if engine == "paddleocr":
            try:
                pm = get_last_paddleocr_meta()
                if isinstance(pm, dict):
                    paddle_meta = pm
            except Exception:
                paddle_meta = None

            if paddle_meta is not None:
                used_gpu = paddle_meta.get("use_gpu_final")
                if used_gpu is None:
                    used_gpu = paddle_meta.get("use_gpu_effective")
                paddle_note = (
                    f"GPU_detected={paddle_meta.get('GPU_detected')}; "
                    f"CUDNN_version={paddle_meta.get('CUDNN_version')}; "
                    f"Driver_status={paddle_meta.get('Driver_status')}; "
                    f"used_gpu={used_gpu}; "
                    f"gpu_fallback_to_cpu={paddle_meta.get('gpu_fallback_to_cpu')}"
                )

        if on_progress is not None:
            try:
                evt: Dict[str, Any] = {
                    "type": "stage",
                    "stage": "ocr_call_done",
                    "method": method,
                    "page_index": page_index,
                    "page_done": page_done,
                    "page_count": page_count,
                    "render_ms": int(render_ms),
                    "ocr_ms": int(ocr_ms),
                }
                if engine == "paddleocr" and paddle_meta is not None:
                    used_gpu = paddle_meta.get("use_gpu_final")
                    if used_gpu is None:
                        used_gpu = paddle_meta.get("use_gpu_effective")
                    evt.update(
                        {
                            "GPU_detected": paddle_meta.get("GPU_detected"),
                            "CUDNN_version": paddle_meta.get("CUDNN_version"),
                            "Driver_status": paddle_meta.get("Driver_status"),
                            "paddle_use_gpu": used_gpu,
                            "paddle_gpu_fallback": paddle_meta.get(
                                "gpu_fallback_to_cpu"
                            ),
                        }
                    )
                on_progress(evt)
            except Exception:
                pass

        note = f"render_ms={int(render_ms)}; ocr_ms={int(ocr_ms)}"
        if paddle_note:
            note = note + "; " + str(paddle_note)
        return normalize_text(text), None, note
    except Exception as e:
        return "", _safe_err(e), None


def extract_pdf_with_fallback(
    project_root: str,
    pdf_path: str,
    *,
    request_id: Optional[str] = None,
    sort: bool = False,
    keep_hyphens: bool = False,
    drop_furigana: bool = True,
    text_engine: str = "auto",
    ocr_engine: str = "tesseract",
    ocr_lang: str = "jpn+eng",
    page_indices: Optional[List[int]] = None,
    stop_file: Optional[str] = None,
    on_progress: Optional[Callable[[Dict[str, Any]], None]] = None,
    on_page_text: Optional[Callable[[int, str], None]] = None,
) -> Tuple[List[Tuple[int, str]], Dict[str, Any]]:
    start_ms = _now_ms()
    pdf_name = os.path.basename(pdf_path)

    fitz_doc = _fitz_open(pdf_path)
    page_count = len(fitz_doc)

    if page_indices is None:
        selected_page_indices = list(range(page_count))
    else:
        # Validate and de-duplicate while preserving order.
        seen: set[int] = set()
        selected_page_indices: List[int] = []
        for idx in page_indices:
            if not isinstance(idx, int):
                raise ValueError("page_indices must contain only integers")
            if idx < 0 or idx >= page_count:
                raise ValueError(f"Page out of range: {idx + 1}")
            if idx in seen:
                continue
            seen.add(idx)
            selected_page_indices.append(idx)

    selected_page_count = len(selected_page_indices)
    if selected_page_count <= 0:
        raise ValueError("No pages selected")

    stopped = False

    requested_ocr_engine = str(ocr_engine)
    ocr_engine = _canonical_ocr_engine(requested_ocr_engine)

    requested_ocr_lang = str(ocr_lang)
    (
        ocr_available,
        ocr_unavailable_error,
        tesseract_cmd,
        tesseract_languages,
        effective_ocr_lang,
    ) = _tesseract_ready_for_ocr_lang(requested_ocr_lang)
    ocr_lang = effective_ocr_lang

    requested_text_engine = str(text_engine)
    text_engine = _canonical_text_engine(requested_text_engine)

    ebook_convert_cmd: Optional[str] = None
    ebook_convert_ready: Optional[bool] = None
    ebook_convert_error: Optional[str] = None
    if text_engine == "calibre":
        ebook_convert_cmd, err = _resolve_ebook_convert_cmd(project_root)
        if not ebook_convert_cmd:
            ebook_convert_ready = False
            ebook_convert_error = err
        else:
            ok, probe_err = _probe_ebook_convert(ebook_convert_cmd, cwd=project_root)
            ebook_convert_ready = bool(ok)
            if not ok:
                ebook_convert_error = probe_err

    if on_progress is not None:
        try:
            on_progress(
                {
                    "type": "start",
                    "page_count": selected_page_count,
                    "pdf_page_count": page_count,
                    "requested_ocr_engine": requested_ocr_engine,
                    "ocr_engine": ocr_engine,
                    "requested_ocr_lang": requested_ocr_lang,
                    "ocr_lang": ocr_lang,
                    "requested_text_engine": requested_text_engine,
                    "text_engine": text_engine,
                }
            )
        except Exception:
            pass

    ocrmypdf_ran: Optional[bool] = None
    ocrmypdf_ok: Optional[bool] = None
    ocrmypdf_duration_ms: Optional[int] = None
    ocrmypdf_error: Optional[str] = None

    # Optional: preprocess the PDF using OCRmyPDF (PDF-level OCR) when requested.
    effective_pdf_path = pdf_path
    if ocr_engine == "ocrmypdf":
        ocrmypdf_ran = True
        if not ocr_available:
            ocrmypdf_ok = False
            ocrmypdf_error = ocr_unavailable_error or "Tesseract is not available"
        else:
            try:
                out_pdf = os.path.join(os.path.dirname(pdf_path), "ocrmypdf_output.pdf")
                pages_arg = _pages_arg_from_indices(selected_page_indices)
                ok, code, dur, err_tail = _run_ocrmypdf_preprocess(
                    project_root,
                    input_pdf=pdf_path,
                    output_pdf=out_pdf,
                    ocr_lang=ocr_lang,
                    pages_arg=pages_arg,
                    tesseract_cmd=tesseract_cmd,
                    stop_file=stop_file,
                )
                ocrmypdf_ok = bool(ok)
                ocrmypdf_duration_ms = int(dur)
                if ok:
                    effective_pdf_path = out_pdf
                    # Re-open document handles on the OCR'd PDF.
                    try:
                        fitz_doc.close()
                    except Exception:
                        pass
                    fitz_doc = _fitz_open(effective_pdf_path)
                    page_count = len(fitz_doc)
                else:
                    ocrmypdf_error = (
                        err_tail or ""
                    ).strip() or f"ocrmypdf failed with exit code {code}"
            except Exception as e:
                ocrmypdf_ok = False
                ocrmypdf_error = _safe_err(e)

    plumber_pdf = None
    try:
        plumber_pdf = _plumber_open(effective_pdf_path)
    except Exception:
        plumber_pdf = None

    pdftext_pages = _try_pdftext_paginated(
        project_root,
        effective_pdf_path,
        sort=sort,
        keep_hyphens=keep_hyphens,
    )

    out_pages: List[Tuple[int, str]] = []
    page_debugs: List[PageDebug] = []

    def _paddle_cuda_empty_cache_best_effort() -> None:
        try:
            import paddle  # type: ignore

            cuda_mod = getattr(getattr(paddle, "device", None), "cuda", None)
            if cuda_mod is None:
                return
            empty_cache = getattr(cuda_mod, "empty_cache", None)
            if callable(empty_cache):
                empty_cache()
        except Exception:
            return

    for done_index, page_index in enumerate(selected_page_indices):
        if stop_file and os.path.isfile(stop_file):
            stopped = True
            break

        if on_progress is not None:
            try:
                on_progress(
                    {
                        "type": "stage",
                        "stage": "page_start",
                        "page_index": page_index,
                        "page_done": done_index,
                        "page_count": selected_page_count,
                        "pdf_page": page_index + 1,
                        "selected_page": done_index + 1,
                    }
                )
            except Exception:
                pass

        attempts: List[AttemptDebug] = []
        selected: Optional[str] = None
        final_text = ""

        direct_candidates: List[Tuple[str, str]] = []
        layout_candidates: List[Tuple[str, str]] = []

        # 1) Direct Extraction (keep as fallback candidates)
        if plumber_pdf is not None:
            t0 = _now_ms()
            try:
                text = _try_pdfplumber_text(plumber_pdf, page_index)
                ok = is_useful_text(text)
                attempts.append(
                    AttemptDebug(
                        method="direct/pdfplumber",
                        ok=ok,
                        text_len=len(text),
                        duration_ms=_now_ms() - t0,
                    )
                )
                if ok:
                    direct_candidates.append(("direct/pdfplumber", text))
            except Exception as e:
                attempts.append(
                    AttemptDebug(
                        method="direct/pdfplumber",
                        ok=False,
                        text_len=0,
                        duration_ms=_now_ms() - t0,
                        error=_safe_err(e),
                    )
                )

        if selected is None:
            t0 = _now_ms()
            try:
                text = _try_fitz_text(fitz_doc, page_index)
                ok = is_useful_text(text)
                attempts.append(
                    AttemptDebug(
                        method="direct/pymupdf",
                        ok=ok,
                        text_len=len(text),
                        duration_ms=_now_ms() - t0,
                    )
                )
                if ok:
                    direct_candidates.append(("direct/pymupdf", text))
            except Exception as e:
                attempts.append(
                    AttemptDebug(
                        method="direct/pymupdf",
                        ok=False,
                        text_len=0,
                        duration_ms=_now_ms() - t0,
                        error=_safe_err(e),
                    )
                )

        # 2) Layout-Aware Extraction (preferred when it works)
        has_text_layer = _fitz_has_text_layer(fitz_doc, page_index)
        if not has_text_layer:
            attempts.append(
                AttemptDebug(
                    method="layout/text-layer-check",
                    ok=False,
                    text_len=0,
                    duration_ms=0,
                    note="No text layer detected on page",
                )
            )
        else:
            # 2a) pdftext (repo tool)
            if pdftext_pages is not None and page_index < len(pdftext_pages):
                t0 = _now_ms()
                text = normalize_text(pdftext_pages[page_index])
                ok = is_useful_text(text)
                attempts.append(
                    AttemptDebug(
                        method="layout/pdftext",
                        ok=ok,
                        text_len=len(text),
                        duration_ms=_now_ms() - t0,
                    )
                )
                if ok:
                    layout_candidates.append(("layout/pdftext", text))

            # 2b) PyMuPDF dict+coords (furigana filtering)
            t0 = _now_ms()
            try:
                text = _layout_text_from_fitz(
                    fitz_doc,
                    page_index,
                    drop_furigana=drop_furigana,
                )
                ok = is_useful_text(text)
                attempts.append(
                    AttemptDebug(
                        method="layout/pymupdf-dict",
                        ok=ok,
                        text_len=len(text),
                        duration_ms=_now_ms() - t0,
                    )
                )
                if ok:
                    layout_candidates.append(("layout/pymupdf-dict", text))
            except Exception as e:
                attempts.append(
                    AttemptDebug(
                        method="layout/pymupdf-dict",
                        ok=False,
                        text_len=0,
                        duration_ms=_now_ms() - t0,
                        error=_safe_err(e),
                    )
                )

            # 2c) pdfplumber words+coords
            if plumber_pdf is not None:
                t0 = _now_ms()
                try:
                    text = _layout_text_from_pdfplumber(
                        plumber_pdf,
                        page_index,
                        drop_furigana=drop_furigana,
                    )
                    ok = is_useful_text(text)
                    attempts.append(
                        AttemptDebug(
                            method="layout/pdfplumber-words",
                            ok=ok,
                            text_len=len(text),
                            duration_ms=_now_ms() - t0,
                        )
                    )
                    if ok:
                        layout_candidates.append(("layout/pdfplumber-words", text))
                except Exception as e:
                    attempts.append(
                        AttemptDebug(
                            method="layout/pdfplumber-words",
                            ok=False,
                            text_len=0,
                            duration_ms=_now_ms() - t0,
                            error=_safe_err(e),
                        )
                    )

            # 2d) Calibre ebook-convert (optional)
            if text_engine == "calibre":
                if ebook_convert_ready and ebook_convert_cmd:
                    t0 = _now_ms()
                    text, err = _try_ebook_convert_page_text(
                        project_root,
                        fitz_doc,
                        page_index,
                        ebook_convert_cmd=ebook_convert_cmd,
                    )
                    ok = is_useful_text(text)
                    attempts.append(
                        AttemptDebug(
                            method="layout/calibre",
                            ok=ok,
                            text_len=len(text),
                            duration_ms=_now_ms() - t0,
                            error=err,
                        )
                    )
                    if ok:
                        layout_candidates.append(("layout/calibre", text))
                else:
                    attempts.append(
                        AttemptDebug(
                            method="layout/calibre",
                            ok=False,
                            text_len=0,
                            duration_ms=0,
                            error=ebook_convert_error
                            or "ebook-convert is not available (install Calibre or set EBOOK_CONVERT_CMD)",
                        )
                    )

        # Pick the best candidate.
        best_layout: Optional[Tuple[str, str]] = (
            max(layout_candidates, key=lambda x: _score_text(x[1]))
            if layout_candidates
            else None
        )
        best_direct: Optional[Tuple[str, str]] = (
            max(direct_candidates, key=lambda x: _score_text(x[1]))
            if direct_candidates
            else None
        )

        calibre_candidate = (
            next((c for c in layout_candidates if c[0] == "layout/calibre"), None)
            if layout_candidates
            else None
        )

        if text_engine == "calibre" and calibre_candidate is not None:
            selected, final_text = calibre_candidate
        elif best_layout is not None and best_direct is not None:
            layout_method, layout_text = best_layout
            direct_method, direct_text = best_direct

            layout_score = _score_text(layout_text)
            direct_score = _score_text(direct_text)
            layout_len = len(re.sub(r"\s+", "", normalize_text(layout_text)))
            direct_len = len(re.sub(r"\s+", "", normalize_text(direct_text)))

            if drop_furigana:
                # Prefer layout output if it captured a meaningful portion of content.
                if (direct_len <= 0) or (layout_len >= max(30, int(direct_len * 0.2))):
                    selected, final_text = layout_method, layout_text
                else:
                    selected, final_text = direct_method, direct_text
            else:
                # If we're not dropping furigana, just take the best overall score.
                if layout_score >= direct_score:
                    selected, final_text = layout_method, layout_text
                else:
                    selected, final_text = direct_method, direct_text
        elif best_layout is not None:
            selected, final_text = best_layout
        elif best_direct is not None:
            selected, final_text = best_direct

        # 3) OCR (only if nothing useful so far)
        if selected is None:
            if ocr_engine == "tesseract":
                if not ocr_available:
                    attempts.append(
                        AttemptDebug(
                            method="ocr/tesseract",
                            ok=False,
                            text_len=0,
                            duration_ms=0,
                            error=ocr_unavailable_error,
                        )
                    )
                else:
                    t0 = _now_ms()
                    text, err, note = _ocr_page_tesseract(
                        fitz_doc,
                        page_index,
                        lang=ocr_lang,
                        tesseract_cmd=tesseract_cmd,
                        on_progress=on_progress,
                        page_done=done_index,
                        page_count=selected_page_count,
                    )
                    ok = is_useful_text(text)
                    attempts.append(
                        AttemptDebug(
                            method="ocr/tesseract",
                            ok=ok,
                            text_len=len(text),
                            duration_ms=_now_ms() - t0,
                            error=err,
                            note=note,
                        )
                    )
                    if ok:
                        selected = "ocr/tesseract"
                        final_text = text
            elif ocr_engine == "ocrmypdf":
                # OCRmyPDF is primarily a PDF-level OCR pass; if it wasn't available
                # or a page is still missing text after preprocessing, fall back to
                # per-page Tesseract OCR (best-effort).
                if ocrmypdf_ran and ocrmypdf_ok is False and ocrmypdf_error:
                    attempts.append(
                        AttemptDebug(
                            method="ocr/ocrmypdf",
                            ok=False,
                            text_len=0,
                            duration_ms=0,
                            error=ocrmypdf_error,
                        )
                    )
                if ocr_available:
                    t0 = _now_ms()
                    text, err, note = _ocr_page_tesseract(
                        fitz_doc,
                        page_index,
                        lang=ocr_lang,
                        tesseract_cmd=tesseract_cmd,
                        on_progress=on_progress,
                        page_done=done_index,
                        page_count=selected_page_count,
                    )
                    ok = is_useful_text(text)
                    attempts.append(
                        AttemptDebug(
                            method="ocr/tesseract",
                            ok=ok,
                            text_len=len(text),
                            duration_ms=_now_ms() - t0,
                            error=err,
                            note=(
                                (
                                    "Fallback after OCRmyPDF"
                                    + ("; " + note if note else "")
                                )
                                if note
                                else "Fallback after OCRmyPDF"
                            ),
                        )
                    )
                    if ok:
                        selected = "ocr/tesseract"
                        final_text = text
                elif not attempts or attempts[-1].method != "ocr/ocrmypdf":
                    attempts.append(
                        AttemptDebug(
                            method="ocr/ocrmypdf",
                            ok=False,
                            text_len=0,
                            duration_ms=0,
                            error=ocr_unavailable_error,
                        )
                    )
            else:
                t0 = _now_ms()
                text, err, note = _ocr_page_multi_engine(
                    fitz_doc,
                    page_index,
                    engine=ocr_engine,
                    drop_furigana=drop_furigana,
                    on_progress=on_progress,
                    page_done=done_index,
                    page_count=selected_page_count,
                )
                ok = is_useful_text(text)
                attempts.append(
                    AttemptDebug(
                        method=f"ocr/{ocr_engine}",
                        ok=ok,
                        text_len=len(text),
                        duration_ms=_now_ms() - t0,
                        error=err,
                        note=note,
                    )
                )
                if ok:
                    selected = f"ocr/{ocr_engine}"
                    final_text = text
                elif ocr_engine == "paddleocr" and ocr_available:
                    # If PaddleOCR fails (often due to version/driver issues),
                    # fall back to Tesseract so we still return a usable result.
                    t1 = _now_ms()
                    text2, err2, note2 = _ocr_page_tesseract(
                        fitz_doc,
                        page_index,
                        lang=ocr_lang,
                        tesseract_cmd=tesseract_cmd,
                        on_progress=on_progress,
                        page_done=done_index,
                        page_count=selected_page_count,
                    )
                    ok2 = is_useful_text(text2)
                    attempts.append(
                        AttemptDebug(
                            method="ocr/tesseract",
                            ok=ok2,
                            text_len=len(text2),
                            duration_ms=_now_ms() - t1,
                            error=err2,
                            note=(
                                (
                                    "Fallback after PaddleOCR"
                                    + ("; " + note2 if note2 else "")
                                )
                                if note2
                                else "Fallback after PaddleOCR"
                            ),
                        )
                    )
                    if ok2:
                        selected = "ocr/tesseract"
                        final_text = text2

        final_text = normalize_text(final_text)
        out_pages.append((page_index, final_text))

        if on_page_text is not None:
            try:
                on_page_text(page_index, final_text)
            except Exception:
                pass

        if on_progress is not None:
            try:
                on_progress(
                    {
                        "type": "progress",
                        "page_index": page_index,
                        "page_done": done_index + 1,
                        "page_count": selected_page_count,
                        "selected_method": selected,
                        "final_text_len": len(final_text),
                    }
                )
            except Exception:
                pass

        page_debugs.append(
            PageDebug(
                page_index=page_index,
                selected_method=selected,
                final_text_len=len(final_text),
                attempts=attempts,
            )
        )

        # VRAM optimization: periodically empty Paddle CUDA cache (best-effort).
        # This is useful on small VRAM GPUs (e.g., 4GB).
        if ocr_engine == "paddleocr" and ((done_index + 1) % 10 == 0):
            _paddle_cuda_empty_cache_best_effort()

    try:
        fitz_doc.close()
    except Exception:
        pass
    if plumber_pdf is not None:
        try:
            plumber_pdf.close()
        except Exception:
            pass

    debug = ExtractionDebug(
        request_id=request_id,
        pdf_name=pdf_name,
        page_count=page_count,
        drop_furigana=drop_furigana,
        requested_ocr_engine=requested_ocr_engine,
        ocr_engine=ocr_engine,
        requested_ocr_lang=requested_ocr_lang,
        ocr_lang=ocr_lang,
        requested_text_engine=requested_text_engine,
        text_engine=text_engine,
        ebook_convert_cmd=ebook_convert_cmd,
        ebook_convert_ready=ebook_convert_ready,
        ebook_convert_error=ebook_convert_error,
        tesseract_cmd=tesseract_cmd,
        tesseract_languages=tesseract_languages,
        pages=page_debugs,
        total_duration_ms=_now_ms() - start_ms,
        python=sys.version,
        selected_page_count=selected_page_count,
        selected_pages=[i + 1 for i in selected_page_indices],
        stopped=stopped,
        ocrmypdf_ran=ocrmypdf_ran,
        ocrmypdf_ok=ocrmypdf_ok,
        ocrmypdf_duration_ms=ocrmypdf_duration_ms,
        ocrmypdf_error=ocrmypdf_error,
    )

    return out_pages, asdict(debug)


def debug_json_bytes(debug_obj: Dict[str, Any]) -> bytes:
    return (json.dumps(debug_obj, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
