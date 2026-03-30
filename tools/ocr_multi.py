from __future__ import annotations

from dataclasses import dataclass
from statistics import median
from typing import Iterable, Literal, Optional, Sequence, Tuple

import os
import re


EngineName = Literal["paddleocr"]

_KANA_RE = re.compile(r"[\u3040-\u309F\u30A0-\u30FF]")
_JAPANESE_CHAR_RE = re.compile(r"[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF]")


@dataclass(frozen=True)
class OcrItem:
    text: str
    bbox: Tuple[float, float, float, float]  # (x0, y0, x1, y1)
    confidence: Optional[float] = None


_ASCII_ALNUM_RE = re.compile(r"[A-Za-z0-9]")


def _env_bool(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None:
        return default
    v = str(raw).strip().lower()
    if not v:
        return default
    if v in {"1", "true", "yes", "on"}:
        return True
    if v in {"0", "false", "no", "off"}:
        return False
    return default


def _env_int(name: str, default: int) -> int:
    raw = os.getenv(name)
    if raw is None:
        return default
    try:
        return int(str(raw).strip())
    except Exception:
        return default


def _env_str(name: str, default: str) -> str:
    raw = os.getenv(name)
    if raw is None:
        return default
    v = str(raw).strip()
    return v if v else default


def _has_nvidia_gpu() -> bool:
    try:
        import shutil
        import subprocess

        exe = shutil.which("nvidia-smi")
        if not exe:
            return False
        proc = subprocess.run(
            [exe, "-L"],
            capture_output=True,
            text=True,
            timeout=2,
        )
        if proc.returncode != 0:
            return False
        return bool((proc.stdout or "").strip())
    except Exception:
        return False


def _nvidia_smi_info(*, timeout_s: float = 2.0) -> dict[str, object]:
    """Best-effort NVIDIA driver/GPU probe via nvidia-smi.

    This must never raise (OCR should keep working without it).
    """

    try:
        import shutil
        import subprocess

        exe = shutil.which("nvidia-smi")
        if not exe:
            return {"found": False, "ok": False, "status": "nvidia-smi_not_found"}

        # Prefer a structured query when supported.
        try:
            proc = subprocess.run(
                [
                    exe,
                    "--query-gpu=driver_version,name",
                    "--format=csv,noheader",
                ],
                capture_output=True,
                text=True,
                timeout=float(timeout_s),
            )
            if proc.returncode == 0:
                out = (proc.stdout or "").strip()
                if out:
                    first = out.splitlines()[0]
                    parts = [p.strip() for p in first.split(",")]
                    drv = parts[0] if parts else ""
                    name = parts[1] if len(parts) > 1 else ""
                    status = "OK" + (f"(driver={drv})" if drv else "")
                    return {
                        "found": True,
                        "ok": True,
                        "driver_version": drv or None,
                        "gpu_name": name or None,
                        "status": status,
                    }
        except Exception:
            pass

        # Fallback: list GPUs.
        proc2 = subprocess.run(
            [exe, "-L"],
            capture_output=True,
            text=True,
            timeout=float(timeout_s),
        )
        if proc2.returncode == 0 and (proc2.stdout or "").strip():
            first = (proc2.stdout or "").strip().splitlines()[0]
            return {
                "found": True,
                "ok": True,
                "gpu_name": first.strip() or None,
                "status": "OK",
            }

        tail = ((proc2.stderr or "") or "").strip()
        tail = tail.splitlines()[-1] if tail else ""
        return {
            "found": True,
            "ok": False,
            "status": f"failed(code={proc2.returncode})"
            + (f": {tail}" if tail else ""),
        }
    except Exception as e:
        return {
            "found": False,
            "ok": False,
            "status": f"error({type(e).__name__}: {e})",
        }


def _paddle_cuda_available() -> bool:
    try:
        import paddle  # type: ignore
    except Exception:
        return False

    # Some Paddle builds crash/raise when PIR API is enabled. Disable it early.
    try:
        set_flags = getattr(paddle, "set_flags", None)
        if callable(set_flags):
            set_flags({"FLAGS_enable_pir_api": 0})
    except Exception:
        pass

    compiled = False
    for fn in (
        getattr(paddle, "is_compiled_with_cuda", None),
        getattr(getattr(paddle, "device", None), "is_compiled_with_cuda", None),
    ):
        if callable(fn):
            try:
                compiled = bool(fn())
                break
            except Exception:
                continue
    if not compiled:
        return False

    try:
        cuda = getattr(getattr(paddle, "device", None), "cuda", None)
        if cuda is not None:
            device_count = getattr(cuda, "device_count", None)
            if callable(device_count) and int(device_count()) > 0:
                return True
    except Exception:
        pass

    # Fallback: if drivers exist but Paddle can't enumerate devices, still avoid
    # forcing GPU unless user explicitly opted in.
    return _has_nvidia_gpu()


_PADDLE_SYSINFO: Optional[dict[str, object]] = None
_LAST_PADDLEOCR_META: Optional[dict[str, object]] = None


def paddle_system_diagnostics() -> dict[str, object]:
    """Collect system-level Paddle GPU diagnostics (cached).

    Output keys are JSON-friendly so they can be embedded into debug.json.
    """

    global _PADDLE_SYSINFO
    if isinstance(_PADDLE_SYSINFO, dict):
        return dict(_PADDLE_SYSINFO)

    info: dict[str, object] = {
        "GPU_detected": False,
        "CUDNN_version": None,
        "CUDA_version": None,
        "Driver_status": None,
        "paddle_compiled_with_cuda": False,
        "cuda_device_count": 0,
    }

    try:
        import paddle  # type: ignore

        # Some builds are unstable with PIR execution paths.
        try:
            set_flags = getattr(paddle, "set_flags", None)
            if callable(set_flags):
                set_flags({"FLAGS_enable_pir_api": 0})
        except Exception:
            pass

        compiled = False
        fn = getattr(paddle, "is_compiled_with_cuda", None)
        if callable(fn):
            try:
                compiled = bool(fn())
            except Exception:
                compiled = False
        info["paddle_compiled_with_cuda"] = bool(compiled)

        try:
            ver = getattr(paddle, "version", None)
            if ver is not None:
                cuda_fn = getattr(ver, "cuda", None)
                cudnn_fn = getattr(ver, "cudnn", None)
                if callable(cuda_fn):
                    info["CUDA_version"] = cuda_fn()
                if callable(cudnn_fn):
                    info["CUDNN_version"] = cudnn_fn()
        except Exception:
            pass

        try:
            cuda_mod = getattr(getattr(paddle, "device", None), "cuda", None)
            if cuda_mod is not None:
                dc = getattr(cuda_mod, "device_count", None)
                if callable(dc):
                    info["cuda_device_count"] = int(dc())
        except Exception:
            pass

        info["GPU_detected"] = (
            bool(info["paddle_compiled_with_cuda"])
            and int(info.get("cuda_device_count") or 0) > 0
        )
    except Exception as e:
        info["paddle_import_error"] = f"{type(e).__name__}: {e}"

    smi = _nvidia_smi_info(timeout_s=2.0)
    info["Driver_status"] = smi.get("status")
    if smi.get("driver_version"):
        info["Driver_version"] = smi.get("driver_version")
    if smi.get("gpu_name"):
        info["Driver_gpu"] = smi.get("gpu_name")

    _PADDLE_SYSINFO = dict(info)
    return dict(info)


def get_last_paddleocr_meta() -> Optional[dict[str, object]]:
    """Return metadata from the most recent PaddleOCR run (best-effort)."""

    global _LAST_PADDLEOCR_META
    if not isinstance(_LAST_PADDLEOCR_META, dict):
        return None
    return dict(_LAST_PADDLEOCR_META)


def _auto_paddle_use_gpu() -> bool:
    # Allow explicit override.
    if os.getenv("PADDLEOCR_USE_GPU") is not None:
        return _env_bool("PADDLEOCR_USE_GPU", False)
    global _AUTO_PADDLE_USE_GPU
    cached = _AUTO_PADDLE_USE_GPU
    if cached is not None:
        return bool(cached)
    val = bool(_paddle_cuda_available())
    _AUTO_PADDLE_USE_GPU = val
    return val


_AUTO_PADDLE_USE_GPU: Optional[bool] = None
_FORCE_PADDLEOCR_CPU_NO_MKLDNN: bool = False


def _silence_noisy_paddle_logs(*, show_log: bool) -> None:
    if show_log:
        return
    try:
        import logging
        import warnings

        warnings.filterwarnings(
            "ignore",
            message=r"No ccache found\.",
            category=UserWarning,
        )

        for name in ("paddle", "paddleocr", "ppocr", "PaddleOCR", "paddlex"):
            logger = logging.getLogger(name)
            logger.setLevel(logging.ERROR)
            logger.propagate = False
    except Exception:
        pass


def _downscale_rgb_array(arr, *, max_width: int):
    """Downscale an HxWx3 RGB ndarray to max_width (keeps aspect ratio)."""

    try:
        h, w = arr.shape[:2]
    except Exception:
        return arr

    if not max_width or max_width <= 0 or w <= max_width:
        return arr

    scale = float(max_width) / float(w)
    new_w = int(max_width)
    new_h = max(1, int(round(float(h) * scale)))

    # Prefer OpenCV when available (fast), fall back to PIL.
    try:
        import cv2  # type: ignore

        return cv2.resize(arr, (new_w, new_h), interpolation=cv2.INTER_AREA)
    except Exception:
        try:
            from PIL import Image

            im = Image.fromarray(arr)
            resample = (
                Image.Resampling.LANCZOS
                if hasattr(Image, "Resampling")
                else Image.LANCZOS
            )
            im2 = im.resize((new_w, new_h), resample=resample)
            import numpy as np

            return np.array(im2)
        except Exception:
            return arr


def _normalize_text(text: str) -> str:
    text = text or ""
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    # Keep newlines/tabs; drop other control chars.
    text = "".join(ch for ch in text if ch in "\n\t" or ord(ch) >= 32)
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


def _apply_character_mapping(text: str) -> str:
    if not text:
        return text

    # Contextual fixes for visually similar glyphs.
    # - '<' inside Japanese text is often a misread 'く'.
    text = re.sub(
        r"(?<=[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF])<(?=[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF])",
        "く",
        text,
    )
    # - 'く' inside ASCII contexts is often a misread '<'.
    text = re.sub(r"(?<=[A-Za-z0-9])く(?=[A-Za-z0-9])", "<", text)

    # Very conservative single-token fix.
    lines: list[str] = []
    for line in text.splitlines():
        stripped = line.strip()
        if stripped == "じ":
            lines.append(line.replace("じ", "上"))
        else:
            lines.append(line)
    return "\n".join(lines)


def clean_ocr_text(text: str) -> str:
    """Lightweight post-processing for noisy OCR output."""

    text = _normalize_text(text)
    if not text:
        return ""

    text = _apply_character_mapping(text)

    cleaned_lines: list[str] = []
    for line in text.splitlines():
        ln = line

        # Regex-style cleaning for common OCR noise.
        ln = ln.replace("℃", "")
        ln = ln.replace("†", "")

        has_jp = bool(_JAPANESE_CHAR_RE.search(ln))
        has_ascii = bool(_ASCII_ALNUM_RE.search(ln))
        if has_jp and not has_ascii:
            ln = re.sub(r"[<>\*]", "", ln)

        cleaned_lines.append(ln)

    text = "\n".join(cleaned_lines)
    text = _join_spaced_japanese_chars(text)
    return _normalize_text(text)


def kana_ratio(text: str) -> float:
    compact = re.sub(r"\s+", "", text or "")
    if not compact:
        return 0.0
    kana = len(_KANA_RE.findall(compact))
    return kana / len(compact)


def contains_japanese(text: str) -> bool:
    return bool(_JAPANESE_CHAR_RE.search(text or ""))


def _bbox_from_quad(
    quad: Sequence[Sequence[float]],
) -> Tuple[float, float, float, float]:
    xs = [float(p[0]) for p in quad]
    ys = [float(p[1]) for p in quad]
    return min(xs), min(ys), max(xs), max(ys)


def _canonical_engine_name(engine_name: str) -> EngineName:
    return "paddleocr"


def ensure_engine_available(engine_name: str) -> None:
    """Raise a helpful error if the requested engine isn't installed."""

    name = _canonical_engine_name(engine_name)

    if name == "paddleocr":
        try:
            import torch  # noqa: F401
        except Exception:
            pass

        try:
            import warnings

            os.environ.setdefault("PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK", "True")

            # Suppress noisy Paddle/PaddleX logs as early as possible (before
            # importing `paddle`, since some logs/warnings happen at import time).
            show_log = _env_bool("PADDLEOCR_SHOW_LOG", False)
            if not show_log:
                os.environ.setdefault("FLAGS_minloglevel", "3")
                os.environ.setdefault("GLOG_minloglevel", "3")

                warnings.filterwarnings(
                    "ignore",
                    message=r"No ccache found\.",
                    category=UserWarning,
                )
        except Exception:
            pass

        try:
            import paddle

            # Avoid PIR-mode execution paths that can crash on some CPU builds.
            try:
                paddle.set_flags({"FLAGS_enable_pir_api": 0})
            except Exception:
                pass

            # Compatibility shim:
            # Some PaddleOCR builds call AnalysisConfig.set_optimization_level(), but
            # certain PaddlePaddle versions don't expose that method.
            try:
                cfg = getattr(
                    getattr(getattr(paddle, "base", None), "libpaddle", None),
                    "AnalysisConfig",
                    None,
                )
                if cfg is not None and not hasattr(cfg, "set_optimization_level"):
                    try:
                        setattr(
                            cfg, "set_optimization_level", lambda self, *_a, **_k: None
                        )
                    except Exception:
                        pass
            except Exception:
                pass
        except Exception as e:  # pragma: no cover
            raise RuntimeError(
                "PaddlePaddle is not available in this Python environment. "
                "Install it in the repo root .venv, e.g.:\n\n"
                "  .\\.venv\\Scripts\\python.exe -m pip install paddlepaddle\n\n"
                f"Original error: {type(e).__name__}: {e}"
            )

        try:
            import paddleocr  # noqa: F401
        except Exception as e:  # pragma: no cover
            raise RuntimeError(
                "PaddleOCR is not available in this Python environment. "
                "Install it in the repo root .venv, e.g.:\n\n"
                "  .\\.venv\\Scripts\\python.exe -m pip install paddleocr\n\n"
                f"Original error: {type(e).__name__}: {e}"
            )
        return


_PADDLE_OCRS: dict[tuple[str, bool], object] = {}


def _get_paddle_ocr(*, lang: str, use_gpu: bool) -> object:
    key = (str(lang), bool(use_gpu))
    ocr = _PADDLE_OCRS.get(key)
    if ocr is not None:
        return ocr

    try:
        import torch  # noqa: F401
    except Exception:
        pass

    show_log = _env_bool("PADDLEOCR_SHOW_LOG", False)
    use_angle_cls = _env_bool("PADDLEOCR_USE_ANGLE_CLS", True)

    # GPU tuning (best-effort; may be ignored by some PaddleOCR versions).
    precision = _env_str("PADDLEOCR_PRECISION", "")
    gpu_mem_mb = max(0, _env_int("PADDLEOCR_GPU_MEM_MB", 0))
    rec_batch_num = max(0, _env_int("PADDLEOCR_REC_BATCH_NUM", 0))

    # CPU optimizations:
    # - MKLDNN/oneDNN can be unstable on some Windows builds.
    #   Allow enabling via env var; we also have runtime fallbacks.
    enable_mkldnn = _env_bool("PADDLEOCR_ENABLE_MKLDNN", False)
    cpu_threads = max(1, _env_int("PADDLEOCR_CPU_THREADS", 4))
    ir_optim = _env_bool("PADDLEOCR_IR_OPTIM", True)

    try:
        os.environ.setdefault("PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK", "True")

        # Reduce noisy Paddle/PaddleOCR logging unless explicitly requested.
        if not show_log:
            os.environ.setdefault("FLAGS_minloglevel", "3")
            os.environ.setdefault("GLOG_minloglevel", "3")
    except Exception:
        pass

    _silence_noisy_paddle_logs(show_log=bool(show_log))

    # Disable PIR API right after importing paddle.
    try:
        import paddle  # type: ignore

        try:
            paddle.set_flags({"FLAGS_enable_pir_api": 0})
        except Exception:
            pass

        # Compatibility shim (see ensure_engine_available).
        try:
            cfg = getattr(
                getattr(getattr(paddle, "base", None), "libpaddle", None),
                "AnalysisConfig",
                None,
            )
            if cfg is not None and not hasattr(cfg, "set_optimization_level"):
                try:
                    setattr(cfg, "set_optimization_level", lambda self, *_a, **_k: None)
                except Exception:
                    pass
        except Exception:
            pass
    except Exception:
        pass

    from paddleocr import PaddleOCR

    device = "gpu" if bool(use_gpu) else "cpu"
    if device == "cpu" and _FORCE_PADDLEOCR_CPU_NO_MKLDNN:
        enable_mkldnn = False

    def _is_unsupported_kwarg_error(exc: Exception) -> bool:
        if not isinstance(exc, (TypeError, ValueError)):
            return False
        msg = str(exc).lower()
        return (
            "unexpected keyword" in msg
            or "got an unexpected keyword" in msg
            or "unknown argument" in msg
        )

    def _is_missing_opt_level(exc: Exception) -> bool:
        if not isinstance(exc, AttributeError):
            return False
        return "set_optimization_level" in str(exc)

    # PaddleOCR keyword arguments vary significantly across versions.
    # We try a few compatible shapes and fall back gracefully.
    # IMPORTANT (PaddleOCR 2.x):
    # PaddleOCR's Python API accepts arbitrary kwargs and silently ignores
    # unknown ones. If we don't pass `use_gpu` explicitly, it will fall back to
    # its CLI default (often GPU=True when available), which can later crash/
    # fail at inference time (e.g. missing cuDNN DLLs) even when our caller
    # requested CPU.
    base: dict[str, object] = {
        "use_angle_cls": bool(use_angle_cls),
        "lang": str(lang),
        "use_gpu": bool(use_gpu),
    }

    # GPU tweaks (some versions support these; some don't).
    base_variants: list[dict[str, object]] = [base]
    if device == "gpu":
        base_variants = [
            {**base, "use_dilation": True, "det_db_score_mode": "fast"},
            base,
        ]

    # Extra GPU-only kwargs (try with extras first, then without).
    gpu_kw_variants: list[dict[str, object]] = [{}]
    if device == "gpu":
        extra: dict[str, object] = {}
        if precision:
            extra["precision"] = str(precision)
        # User-requested knob (primarily a CPU optimization, but some PaddleOCR
        # versions accept it regardless of device).
        if enable_mkldnn:
            extra["enable_mkldnn"] = bool(enable_mkldnn)
        if gpu_mem_mb > 0:
            extra["gpu_mem"] = int(gpu_mem_mb)
        if rec_batch_num > 0:
            extra["rec_batch_num"] = int(rec_batch_num)
        if extra:
            gpu_kw_variants = [extra, {}]

    # CPU-only optimizations (only relevant when device == cpu).
    cpu_kw_variants: list[dict[str, object]] = [{}]
    if device == "cpu":
        cpu_kw_variants = [
            {
                "enable_mkldnn": bool(enable_mkldnn),
                "ir_optim": bool(ir_optim),
                "cpu_threads": int(cpu_threads),
            },
            {"enable_mkldnn": bool(enable_mkldnn), "cpu_threads": int(cpu_threads)},
            {"ir_optim": bool(ir_optim), "cpu_threads": int(cpu_threads)},
            {"cpu_threads": int(cpu_threads)},
            {"enable_mkldnn": bool(enable_mkldnn), "ir_optim": bool(ir_optim)},
            {"enable_mkldnn": bool(enable_mkldnn)},
            {"ir_optim": bool(ir_optim)},
            {},
        ]

    candidates: list[dict[str, object]] = []

    # Prefer the newer "device" style when available.
    for base_kw in base_variants:
        for gpu_kw in gpu_kw_variants:
            for cpu_kw in cpu_kw_variants:
                kw = {**base_kw, **gpu_kw, "device": device, **cpu_kw}
                candidates.append({**kw, "show_log": bool(show_log)})
                candidates.append({**kw})

    # Fall back to older "use_gpu" style.
    for base_kw in base_variants:
        for gpu_kw in gpu_kw_variants:
            for cpu_kw in cpu_kw_variants:
                kw = {**base_kw, **gpu_kw, "use_gpu": bool(use_gpu), **cpu_kw}
                candidates.append({**kw, "show_log": bool(show_log)})
                candidates.append({**kw})

    # Minimal fallbacks.
    candidates.append({**base, "show_log": bool(show_log)})
    candidates.append({**base})

    last_unsupported: Exception | None = None
    for kw in candidates:
        try:
            ocr = PaddleOCR(**kw)
            _PADDLE_OCRS[key] = ocr
            return ocr
        except Exception as e:
            if _is_unsupported_kwarg_error(e):
                last_unsupported = e
                continue
            if _is_missing_opt_level(e):
                # Treat as a recoverable compatibility issue: try other kw shapes.
                last_unsupported = e
                continue
            raise

    # If we only hit unsupported-kwarg errors, surface the last one.
    if last_unsupported is not None:
        raise last_unsupported
    raise RuntimeError("Failed to construct PaddleOCR")
    # (unreachable)


def extract_items(
    image,
    engine_name: str,
    *,
    easyocr_langs: Sequence[str] = ("ja", "en"),
    easyocr_gpu: bool = False,
    paddle_lang: str = "japan",
    paddle_use_gpu: Optional[bool] = None,
) -> list[OcrItem]:
    """Run OCR and return per-box items with bboxes.

    `image` is a PIL Image (kept untyped to avoid importing PIL at module import time).
    """

    global _FORCE_PADDLEOCR_CPU_NO_MKLDNN, _LAST_PADDLEOCR_META

    name = _canonical_engine_name("paddleocr")

    if name == "paddleocr":
        import numpy as np

        use_gpu_requested = (
            bool(paddle_use_gpu)
            if paddle_use_gpu is not None
            else _auto_paddle_use_gpu()
        )

        diag = paddle_system_diagnostics()
        gpu_detected = bool(diag.get("GPU_detected"))
        use_gpu = bool(use_gpu_requested) and bool(gpu_detected)

        meta: dict[str, object] = {
            "engine": "paddleocr",
            "use_gpu_requested": bool(use_gpu_requested),
            "use_gpu_effective": bool(use_gpu),
            "GPU_detected": diag.get("GPU_detected"),
            "CUDNN_version": diag.get("CUDNN_version"),
            "Driver_status": diag.get("Driver_status"),
        }
        if bool(use_gpu_requested) and not bool(use_gpu):
            meta["gpu_disabled_reason"] = (
                "GPU not detected by Paddle (compiled_with_cuda/device_count)"
            )

        try:
            ocr = _get_paddle_ocr(lang=paddle_lang, use_gpu=use_gpu)
        except Exception as e:
            # If GPU init fails, fall back to CPU so we still return some text.
            if use_gpu:
                meta["gpu_init_error"] = f"{type(e).__name__}: {e}"
                meta["gpu_fallback_to_cpu"] = True
                use_gpu = False
                ocr = _get_paddle_ocr(lang=paddle_lang, use_gpu=False)
            else:
                raise

        # PaddleOCR uses OpenCV-style images (BGR) in many setups.
        arr = np.array(image.convert("RGB"))
        max_width = _env_int("OCR_MAX_WIDTH", 1500)
        arr = _downscale_rgb_array(arr, max_width=max_width)
        bgr = arr[:, :, ::-1]

        def _call_paddle(ocr_obj, img_bgr):
            try:
                return ocr_obj.ocr(img_bgr, cls=True)
            except TypeError:
                return ocr_obj.ocr(img_bgr)

        def _gpu_sync() -> None:
            # Ensure GPU work is completed before we interpret results.
            try:
                import paddle  # type: ignore

                cuda_mod = getattr(getattr(paddle, "device", None), "cuda", None)
                if cuda_mod is not None:
                    sync = getattr(cuda_mod, "synchronize", None)
                    if callable(sync):
                        sync()
            except Exception:
                return

        def _gpu_empty_cache() -> None:
            try:
                import paddle  # type: ignore

                cuda_mod = getattr(getattr(paddle, "device", None), "cuda", None)
                if cuda_mod is not None:
                    empty_cache = getattr(cuda_mod, "empty_cache", None)
                    if callable(empty_cache):
                        empty_cache()
            except Exception:
                return

        def _paddle_raw_to_items(raw_obj: object) -> list[OcrItem]:
            if (
                isinstance(raw_obj, (list, tuple))
                and raw_obj
                and isinstance(raw_obj[0], dict)
                and ("rec_texts" in raw_obj[0])
                and ("rec_polys" in raw_obj[0])
            ):
                res0 = raw_obj[0]
                polys = res0.get("rec_polys") or []
                texts = res0.get("rec_texts") or []
                scores = res0.get("rec_scores") or []

                out_items: list[OcrItem] = []
                for i, (poly, txt) in enumerate(zip(polys, texts)):
                    if not txt:
                        continue
                    text_val = txt[0] if isinstance(txt, (list, tuple)) else txt
                    if not text_val:
                        continue
                    conf_val = None
                    if i < len(scores):
                        conf_val = scores[i]
                    x0, y0, x1, y1 = _bbox_from_quad(poly)
                    out_items.append(
                        OcrItem(
                            text=str(text_val),
                            bbox=(x0, y0, x1, y1),
                            confidence=(
                                float(conf_val) if conf_val is not None else None
                            ),
                        )
                    )
                return out_items

            def looks_like_line(obj: object) -> bool:
                if not isinstance(obj, (list, tuple)) or len(obj) != 2:
                    return False
                box, rec = obj[0], obj[1]
                if not isinstance(box, (list, tuple)) or len(box) != 4:
                    return False
                if not isinstance(rec, (list, tuple)) or len(rec) != 2:
                    return False
                return True

            # raw can be either:
            # - [ [box, (text, score)], ... ]
            # - [ [ [box, (text, score)], ... ] ]  (nested by image)
            lines_raw: Iterable[object]
            if (
                isinstance(raw_obj, (list, tuple))
                and raw_obj
                and looks_like_line(raw_obj[0])
            ):
                lines_raw = raw_obj
            elif (
                isinstance(raw_obj, (list, tuple))
                and raw_obj
                and isinstance(raw_obj[0], (list, tuple))
                and raw_obj[0]
                and looks_like_line(raw_obj[0][0])
            ):
                lines_raw = raw_obj[0]
            else:
                lines_raw = []

            out_items: list[OcrItem] = []
            for line in lines_raw:
                if not looks_like_line(line):
                    continue
                box = line[0]
                rec = line[1]
                text = (
                    rec[0] if isinstance(rec, (list, tuple)) and len(rec) >= 1 else ""
                )
                conf = (
                    rec[1] if isinstance(rec, (list, tuple)) and len(rec) >= 2 else None
                )
                if not text:
                    continue
                x0, y0, x1, y1 = _bbox_from_quad(box)
                out_items.append(
                    OcrItem(
                        text=str(text),
                        bbox=(x0, y0, x1, y1),
                        confidence=float(conf) if conf is not None else None,
                    )
                )
            return out_items

        def _text_len(items: Sequence[OcrItem]) -> int:
            return sum(len(_normalize_text(it.text)) for it in items if it.text)

        # 1) Run requested device
        try:
            raw = _call_paddle(ocr, bgr)
            if use_gpu:
                _gpu_sync()
        except Exception as e:
            # If GPU call fails, fall back to CPU.
            if use_gpu:
                meta["gpu_error"] = f"{type(e).__name__}: {e}"
                meta["gpu_fallback_to_cpu"] = True
                try:
                    _gpu_empty_cache()
                except Exception:
                    pass
                use_gpu = False
                ocr = _get_paddle_ocr(lang=paddle_lang, use_gpu=False)
                raw = _call_paddle(ocr, bgr)
            else:
                # Some Paddle/PaddleOCR CPU builds crash/raise when MKLDNN/oneDNN/PIR
                # paths are enabled. If that happens, fall back to a safer config.
                if not _FORCE_PADDLEOCR_CPU_NO_MKLDNN:
                    msg = str(e).lower()
                    looks_like_mkldnn = (
                        isinstance(e, NotImplementedError)
                        or ("onednn" in msg)
                        or ("mkldnn" in msg)
                        or ("convertpir" in msg)
                        or ("pir" in msg and "not" in msg and "implement" in msg)
                    )
                    if looks_like_mkldnn:
                        _FORCE_PADDLEOCR_CPU_NO_MKLDNN = True
                        try:
                            _PADDLE_OCRS.pop((str(paddle_lang), False), None)
                        except Exception:
                            pass
                        ocr = _get_paddle_ocr(lang=paddle_lang, use_gpu=False)
                        raw = _call_paddle(ocr, bgr)
                    else:
                        raise
                else:
                    raise

        items = _paddle_raw_to_items(raw)

        # 2) If GPU produced empty text, try CPU automatically.
        if bool(use_gpu) and _text_len(items) <= 0:
            meta["gpu_empty_text"] = True
            meta["gpu_fallback_to_cpu"] = True
            try:
                _gpu_empty_cache()
            except Exception:
                pass
            try:
                ocr_cpu = _get_paddle_ocr(lang=paddle_lang, use_gpu=False)
                raw2 = _call_paddle(ocr_cpu, bgr)
                items2 = _paddle_raw_to_items(raw2)
                if _text_len(items2) > 0:
                    items = items2
                    use_gpu = False
            except Exception as e:
                meta["cpu_fallback_error"] = f"{type(e).__name__}: {e}"

        meta["final_text_len"] = int(_text_len(items))
        meta["use_gpu_final"] = bool(use_gpu)
        _LAST_PADDLEOCR_META = dict(meta)
        return list(items)

    # Should be unreachable because of _canonical_engine_name
    raise ValueError(f"Unsupported OCR engine: {engine_name!r}")


def _median_height(items: Sequence[OcrItem]) -> float:
    hs = [max(0.0, it.bbox[3] - it.bbox[1]) for it in items]
    hs = [h for h in hs if h > 0]
    return float(median(hs)) if hs else 0.0


def filter_furigana_items(
    items: Sequence[OcrItem],
    *,
    drop_furigana: bool,
    kana_ratio_threshold: float = 0.6,
    max_height_ratio: float = 0.65,
) -> list[OcrItem]:
    """Heuristic: drop small kana-heavy boxes (often furigana)."""

    if not drop_furigana:
        return list(items)

    # Estimate a "main text" height from non-kana-heavy boxes first, then fall
    # back to the overall median.
    main_like: list[OcrItem] = []
    for it in items:
        txt = _normalize_text(it.text)
        if not txt:
            continue
        if kana_ratio(txt) < kana_ratio_threshold:
            main_like.append(it)

    h_med = _median_height(main_like) if main_like else _median_height(items)
    if h_med <= 0:
        return list(items)

    out: list[OcrItem] = []
    for it in items:
        txt = _normalize_text(it.text)
        if not txt:
            continue

        h = max(0.0, it.bbox[3] - it.bbox[1])
        if (
            h > 0
            and h < (h_med * max_height_ratio)
            and kana_ratio(txt) >= kana_ratio_threshold
        ):
            continue

        out.append(OcrItem(text=txt, bbox=it.bbox, confidence=it.confidence))
    return out


def items_to_text(items: Sequence[OcrItem]) -> str:
    if not items:
        return ""

    # Normalize early and drop empty segments.
    norm: list[OcrItem] = []
    for it in items:
        txt = _normalize_text(it.text)
        if not txt:
            continue
        norm.append(OcrItem(text=txt, bbox=it.bbox, confidence=it.confidence))
    if not norm:
        return ""

    h_med = _median_height(norm)
    line_tol = max(10.0, h_med * 0.6) if h_med > 0 else 12.0

    # Estimate a typical per-character width for horizontal spacing.
    cw_samples: list[float] = []
    for it in norm:
        compact = re.sub(r"\s+", "", it.text)
        if not compact:
            continue
        w = max(0.0, float(it.bbox[2] - it.bbox[0]))
        cw_samples.append(w / max(1, len(compact)))

    char_w = (
        float(median(cw_samples))
        if cw_samples
        else (h_med * 0.5 if h_med > 0 else 10.0)
    )
    if char_w <= 0:
        char_w = h_med * 0.5 if h_med > 0 else 10.0
    char_w = max(4.0, min(char_w, max(6.0, h_med * 1.2) if h_med > 0 else 24.0))

    # Group into lines by y-center.
    norm_sorted = sorted(
        norm,
        key=lambda it: (((it.bbox[1] + it.bbox[3]) / 2.0), it.bbox[0]),
    )
    line_groups: list[list[OcrItem]] = []
    cur: list[OcrItem] = []
    cur_yc: Optional[float] = None
    for it in norm_sorted:
        yc = (it.bbox[1] + it.bbox[3]) / 2.0
        if cur_yc is None:
            cur = [it]
            cur_yc = float(yc)
            continue
        if abs(float(yc) - float(cur_yc)) <= float(line_tol):
            cur.append(it)
            cur_yc = (float(cur_yc) * (len(cur) - 1) + float(yc)) / float(len(cur))
        else:
            line_groups.append(cur)
            cur = [it]
            cur_yc = float(yc)
    if cur:
        line_groups.append(cur)

    # Build each line with spacing based on X gaps.
    out_lines: list[str] = []
    for segs in line_groups:
        segs_sorted = sorted(segs, key=lambda it: (it.bbox[0], it.bbox[1]))
        parts: list[str] = []
        prev_x1: Optional[float] = None
        for it in segs_sorted:
            txt = it.text
            if not txt:
                continue

            if prev_x1 is None:
                parts.append(txt)
                prev_x1 = float(it.bbox[2])
                continue

            gap = float(it.bbox[0]) - float(prev_x1)
            sep = ""
            if gap > 0:
                if gap >= (char_w * 6.0):
                    sep = "\t"
                elif gap >= (char_w * 1.8):
                    n = int(round(gap / max(1.0, char_w)))
                    n = max(1, min(12, n))
                    sep = " " * n
                elif gap >= (char_w * 0.8):
                    sep = " "
            parts.append(sep + txt)
            prev_x1 = max(float(prev_x1), float(it.bbox[2]))

        line_text = "".join(parts).rstrip()
        if line_text:
            out_lines.append(line_text)

    text = "\n".join(out_lines)
    text = _join_spaced_japanese_chars(text)
    return _normalize_text(text)


def extract_text(
    image,
    engine_name: str,
    *,
    drop_furigana: bool = True,
    easyocr_langs: Sequence[str] = ("ja", "en"),
    easyocr_gpu: bool = False,
    paddle_lang: str = "japan",
    paddle_use_gpu: Optional[bool] = None,
) -> str:
    """One-shot OCR -> cleaned text.

    This intentionally keeps the API small so you can swap engines easily.
    """

    items = extract_items(
        image,
        engine_name,
        easyocr_langs=easyocr_langs,
        easyocr_gpu=easyocr_gpu,
        paddle_lang=paddle_lang,
        paddle_use_gpu=paddle_use_gpu,
    )
    items = filter_furigana_items(items, drop_furigana=drop_furigana)
    return clean_ocr_text(items_to_text(items))
