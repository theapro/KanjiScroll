# KanjiScroll Frontend (Next.js + React + TypeScript)

Bu UI PDF faylni backendga yuboradi va har bir sahifa alohida `.txt` bo‘lgan ZIP ni yuklab beradi.

## 1) Backendni ishga tushirish (Express + TypeScript)

```powershell
cd c:\Users\Apro\Documents\KanjiScroll\backend
npm install
npm run dev
```

Eslatma: backend `npm run dev` ishlaganda Python tool uchun root `.venv` ni avtomatik yaratadi va `requirements.txt` dagi paketlarni o‘rnatadi (1-marta biroz vaqt olishi mumkin).

## 2) Frontendni ishga tushirish

```powershell
cd .\frontend
npm install
npm run dev
```

Brauzer: http://localhost:3000

## API URL sozlamasi

Default backend URL: `http://127.0.0.1:8000`.

Frontend backendga `.env` orqali ulanadi. `frontend/.env.local` ichida:

```bash
NEXT_PUBLIC_API_BASE_URL=http://127.0.0.1:8000
```

Backend CORS uchun `backend/.env` ichida frontend origin bo‘lishi kerak:

```env
CORS_ORIGIN=http://localhost:3000,http://127.0.0.1:3000
```

## Yaponcha PDF

- Agar PDF ichida selectable text bo‘lsa, odatda yaponcha matn ham chiqadi.
- Agar PDF skan/rasm bo‘lsa, OCR kerak bo‘ladi.
