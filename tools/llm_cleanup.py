from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
from typing import Any, Dict, Optional


def _default_cleanup_system_prompt() -> str:
    return (
        "You are a conservative OCR cleanup assistant for Japanese textbooks. "
        "You receive noisy OCR text that may include Japanese (with/without furigana), "
        "English translations, and other languages.\n\n"
        "Rules:\n"
        "- Output ONLY cleaned plain text (no explanations, no markdown).\n"
        "- Do NOT add or invent content. If unsure, keep the original token.\n"
        "- Remove obvious OCR artifacts: random boxes, broken glyph fragments, duplicated noise lines.\n"
        "- Fix spacing where it is clearly broken (especially between Japanese characters).\n"
        "- Preserve line breaks when they reflect separate lines/entries.\n"
    )


def _post_json(
    url: str,
    payload: Dict[str, Any],
    *,
    headers: Dict[str, str],
    timeout_s: float,
) -> Dict[str, Any]:
    body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, data=body, method="POST")
    for k, v in headers.items():
        req.add_header(k, v)

    try:
        with urllib.request.urlopen(req, timeout=timeout_s) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw)
    except urllib.error.HTTPError as e:
        raw = ""
        try:
            raw = e.read().decode("utf-8", errors="replace")
        except Exception:
            pass
        raise RuntimeError(f"LLM HTTP error: {e.code} {e.reason}: {raw}".strip()) from e


def clean_ocr_text_with_openai(
    raw_text: str,
    *,
    api_key: Optional[str] = None,
    base_url: Optional[str] = None,
    model: Optional[str] = None,
    system_prompt: Optional[str] = None,
    temperature: float = 0.0,
    timeout_s: float = 60.0,
) -> str:
    """Send OCR text to an LLM (e.g., GPT-4o) for cleanup.

    Notes:
    - This is intentionally conservative to reduce hallucinations.
    - Requires OPENAI_API_KEY (or api_key argument).

    Environment variables:
    - OPENAI_API_KEY
    - OPENAI_BASE_URL (optional, default https://api.openai.com/v1)
    - OPENAI_MODEL (optional, default gpt-4o)
    """

    raw_text = (raw_text or "").strip()
    if not raw_text:
        return ""

    api_key = api_key or os.getenv("OPENAI_API_KEY")
    if not api_key:
        raise RuntimeError("Missing OPENAI_API_KEY (or pass api_key=...)")

    base_url = (
        base_url or os.getenv("OPENAI_BASE_URL") or "https://api.openai.com/v1"
    ).rstrip("/")
    model = model or os.getenv("OPENAI_MODEL") or "gpt-4o"
    system_prompt = system_prompt or _default_cleanup_system_prompt()

    url = f"{base_url}/chat/completions"
    payload: Dict[str, Any] = {
        "model": model,
        "temperature": float(temperature),
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": raw_text},
        ],
    }

    data = _post_json(
        url,
        payload,
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
        },
        timeout_s=float(timeout_s),
    )

    # Expected shape (Chat Completions): choices[0].message.content
    try:
        choices = data.get("choices")
        if not isinstance(choices, list) or not choices:
            raise KeyError("choices")
        msg = choices[0].get("message")
        if not isinstance(msg, dict):
            raise KeyError("message")
        content = msg.get("content")
        if not isinstance(content, str):
            raise KeyError("content")
        return content.strip()
    except Exception as e:
        raise RuntimeError(f"Unexpected LLM response format: {data}") from e
