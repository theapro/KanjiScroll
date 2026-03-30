# KanjiScroll — Arxitektura / Schema

## 1) End-to-end oqim (frontend → backend → python)

```mermaid
flowchart LR
  UI[Next.js Frontend] -->|POST /extract/start\n(multipart file + query params)| API[Express Backend]
  API -->|spawn python\n tools/extract_pages_zip.py| PY[Python extractor]
  PY -->|stdout JSONL\n(progress events)| API
  API -->|SSE /extract/:id/events| UI
  PY -->|writes pages_text.zip\n(page_0001.txt… + debug.json)| FS[(Temp dir)]
  UI -->|GET /extract/:id/result| API --> FS
  UI -->|POST /extract/:id/stop| API --> FS
```

## 2) Frontend (Next.js)

Asosiy UI:

- frontend/app/page.tsx

Frontend nima qiladi:

- PDF faylni tanlaydi va option’larni query param sifatida yuboradi.
- POST /extract/start (multipart/form-data) → requestId oladi.
- SSE bilan /extract/:id/events’ga ulanib progress ko‘rsatadi.
- Done bo‘lgach GET /extract/:id/result’dan ZIP ni yuklaydi.
- ZIP ichidagi debug.json’ni o‘qib UI’da ko‘rsatadi.

Yuboriladigan query paramlar (UI’dan):

- sort=true|false
- keep_hyphens=true|false
- pages=1-3,5 (ixtiyoriy)
- text_engine=auto|calibre
- ocr_engine=tesseract|easyocr|paddleocr|ocrmypdf
- hardware=gpu|cpu (default: gpu; PaddleOCR GPU/CPU tanlovi)

## 3) Backend (Express + TypeScript)

Asosiy server:

- backend/src/index.ts

Backend endpointlar:

- POST /extract — sync (zip’ni darhol qaytaradi)
- POST /extract/start — async job (requestId qaytaradi)
- GET /extract/:id/events — SSE progress stream
- GET /extract/:id/result — tayyor zip’ni beradi
- POST /extract/:id/stop — stop-file yozib python job’ni “graceful stop” qiladi

Backend qanday ishlaydi:

- Upload qilingan PDF’ni temp papkaga yozadi.
- Python’ni spawn qiladi: tools/extract_pages_zip.py
- Python stdout’dan JSONL progress’ni o‘qib SSE orqali frontend’ga uzatadi.
- Stop bo‘lsa temp ichida STOP fayl yaratadi.

## 4) Python CLI wrapper

CLI:

- tools/extract_pages_zip.py

Vazifasi:

- CLI argumentlarni parse qiladi.
- tools/fallback_extraction.extract_pdf_with_fallback(...) ni chaqiradi.
- Natijani ZIP qiladi:
  - page_0001.txt, page_0002.txt, ...
  - debug.json

## 5) Core extractor (fallback logic)

Asosiy logika:

- tools/fallback_extraction.py

Har sahifa uchun urinishlar (attempts) ketma-ketligi (oddiy sxema):

1. direct/pdfplumber
2. direct/pymupdf
3. layout/pdftext (repo ichidagi pdftext project)
4. layout/pymupdf-dict (furigana filtering bilan)
5. layout/pdfplumber-words (word bbox’lar bilan)
6. layout/calibre (faqat text_engine=calibre bo‘lsa)
7. Agar yuqoridagilar “foydali text” bermasa → OCR:
   - tesseract
   - easyocr / paddleocr (tools/ocr_multi.py orqali)
   - ocrmypdf (PDF-level preprocess; keyin yana extract)

Tanlash qoidasi:

- Har method uchun `is_useful_text()` tekshiruv bor.
- Bir nechta method ishlasa, `_score_text()` bilan eng “yaxshi” tanlanadi.
- Agar text_engine=calibre bo‘lsa va calibre natija chiqarsa, u prefer qilinadi.

## 6) OCR engines (EasyOCR / PaddleOCR)

OCR helper:

- tools/ocr_multi.py

Vazifasi:

- EasyOCR va PaddleOCR import/availability check.
- OCR natijalarini bbox (quti) bo‘yicha OcrItem’larga aylantirib, keyin text qilib join qiladi.

## 7) Output “schema”

### ZIP ichidagi fayllar

- page_0001.txt … page_NNNN.txt
- debug.json

### debug.json (yuqori darajadagi muhim fieldlar)

- requested_ocr_engine / ocr_engine
- requested_ocr_lang / ocr_lang
- requested_text_engine / text_engine
- tesseract_cmd, tesseract_languages
- ebook_convert_cmd, ebook_convert_ready, ebook_convert_error
- ocrmypdf_ran, ocrmypdf_ok, ocrmypdf_duration_ms, ocrmypdf_error
- pages: har sahifa uchun attempts[] va selected_method

### SSE progress eventlar

- start: page_count, pdf_page_count, ocr_engine, ocr_lang, text_engine, ...
- progress: page_index, page_done, page_count, selected_method, final_text_len
- done: ok=true|false, error?, stopped?
