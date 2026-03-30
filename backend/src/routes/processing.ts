import fs from "node:fs/promises";
import path from "node:path";

import express from "express";
import multer from "multer";

import { randomUUID } from "node:crypto";

import { getPool } from "../db/pool.js";
import { log } from "../services/logger.js";
import {
  startProcessingPipeline,
  ExtractOptions,
} from "../services/pipeline.js";
import { uploadsDir } from "../services/paths.js";

type UploadMode = "kanji" | "vocab";

function parseMode(value: unknown): UploadMode | null {
  if (typeof value !== "string") return null;
  const v = value.trim().toLowerCase();
  if (v === "kanji") return "kanji";
  if (v === "vocab" || v === "vocabulary") return "vocab";
  return null;
}

function parseLimit(value: unknown, fallback: number, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.floor(n));
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 100 * 1024 * 1024 },
});

export const processingRouter = express.Router();

processingRouter.post("/upload", upload.single("file"), async (req, res) => {
  const mode =
    parseMode((req.body as any)?.mode) ?? parseMode(req.query.mode) ?? null;

  if (!mode) {
    res.status(400).json({ detail: "Missing/invalid mode (kanji|vocab)" });
    return;
  }

  if (!req.file) {
    res.status(400).json({ detail: "Missing file field: file" });
    return;
  }

  const uploadId = randomUUID();
  const original = req.file.originalname || "upload.pdf";

  const pdfPath = path.join(uploadsDir(), `${uploadId}.pdf`);
  await fs.mkdir(path.dirname(pdfPath), { recursive: true });
  await fs.writeFile(pdfPath, req.file.buffer);

  try {
    const pool = getPool();
    await pool.query(
      "INSERT INTO uploads (id, original_filename, stored_pdf_path, mode, status) VALUES (:id, :name, :path, :mode, 'uploaded')",
      { id: uploadId, name: original, path: pdfPath, mode },
    );

    await log("info", "upload.created", {
      uploadId,
      data: { original, pdfPath, mode },
    });

    res.json({ uploadId });
  } catch (e) {
    await log("error", "upload.db_error", {
      uploadId,
      data: { error: String(e) },
    });
    res.status(500).json({ detail: "Failed to create upload" });
  }
});

processingRouter.post("/process/start", async (req, res) => {
  const body =
    typeof req.body === "object" && req.body !== null ? (req.body as any) : {};
  const uploadId =
    typeof body.uploadId === "string" ? body.uploadId.trim() : "";
  if (!uploadId) {
    res.status(400).json({ detail: "Missing uploadId" });
    return;
  }

  const extract: ExtractOptions | undefined =
    typeof body.extract === "object" && body.extract !== null
      ? (body.extract as ExtractOptions)
      : undefined;

  // Fire-and-forget so the API request returns immediately.
  void startProcessingPipeline({ uploadId, extract }).catch(async (e) => {
    await log("error", "pipeline.unhandled_error", {
      uploadId,
      data: { error: String(e) },
    });
    try {
      const pool = getPool();
      await pool.query(
        "UPDATE uploads SET status='failed', error=:err WHERE id=:id",
        {
          id: uploadId,
          err: String(e),
        },
      );
    } catch {
      // ignore
    }
  });

  res.json({ ok: true, uploadId });
});

processingRouter.get("/status", async (req, res) => {
  const uploadId =
    typeof req.query.uploadId === "string"
      ? req.query.uploadId.trim()
      : typeof req.query.upload_id === "string"
        ? req.query.upload_id.trim()
        : "";

  const pool = getPool();

  try {
    if (uploadId) {
      const [uploadRows] = await pool.query(
        "SELECT id, original_filename, mode, status, extracted_zip_path, error, created_at, updated_at FROM uploads WHERE id=:id",
        { id: uploadId },
      );

      const upload = Array.isArray(uploadRows)
        ? (uploadRows as any[])[0]
        : null;
      if (!upload) {
        res.status(404).json({ detail: "Upload not found" });
        return;
      }

      const [jobCountRows] = await pool.query(
        "SELECT status, COUNT(*) AS n FROM chunk_jobs WHERE upload_id=:id GROUP BY status",
        { id: uploadId },
      );

      const jobCounts: Record<string, number> = {
        pending: 0,
        processing: 0,
        completed: 0,
        failed: 0,
      };
      if (Array.isArray(jobCountRows)) {
        for (const r of jobCountRows as any[]) {
          const s = String(r.status);
          const n = Number(r.n ?? 0);
          if (s in jobCounts) jobCounts[s] = n;
        }
      }

      const [jobs] = await pool.query(
        "SELECT id, status, attempts, next_run_at, locked_at, locked_by, last_error, last_duration_ms, last_cleaned_text, last_ai_raw_response, last_ai_parsed_json, last_extracted_combinations, updated_at FROM chunk_jobs WHERE upload_id=:id ORDER BY id DESC LIMIT 50",
        { id: uploadId },
      );

      const [logs] = await pool.query(
        "SELECT id, level, message, data, upload_id, job_id, created_at FROM job_logs WHERE upload_id=:id ORDER BY id DESC LIMIT 200",
        { id: uploadId },
      );

      res.json({
        ok: true,
        upload,
        jobCounts,
        jobs: Array.isArray(jobs) ? jobs : [],
        logs: Array.isArray(logs) ? logs : [],
      });
      return;
    }

    const [uploads] = await pool.query(
      "SELECT id, original_filename, mode, status, error, created_at, updated_at FROM uploads ORDER BY created_at DESC LIMIT 20",
    );

    const [jobTotals] = await pool.query(
      "SELECT status, COUNT(*) AS n FROM chunk_jobs GROUP BY status",
    );

    const totals: Record<string, number> = {
      pending: 0,
      processing: 0,
      completed: 0,
      failed: 0,
    };
    if (Array.isArray(jobTotals)) {
      for (const r of jobTotals as any[]) {
        const s = String(r.status);
        const n = Number(r.n ?? 0);
        if (s in totals) totals[s] = n;
      }
    }

    const [logs] = await pool.query(
      "SELECT id, level, message, data, upload_id, job_id, created_at FROM job_logs ORDER BY id DESC LIMIT 200",
    );

    res.json({
      ok: true,
      uploads: Array.isArray(uploads) ? uploads : [],
      jobTotals: totals,
      logs: Array.isArray(logs) ? logs : [],
    });
  } catch (e) {
    res.status(500).json({ detail: "Status query failed", error: String(e) });
  }
});

processingRouter.get("/kanji/feed", async (req, res) => {
  const after =
    typeof req.query.after === "string" ? Number(req.query.after) : 0;
  const limit = parseLimit(req.query.limit, 50, 200);

  const pool = getPool();
  const [rows] = await pool.query(
    "SELECT kc.id, kc.word, kc.reading, kc.meaning_en, kc.meaning_uz, kc.example_sentence, k.kanji AS base_kanji FROM kanji_combinations kc JOIN kanji k ON kc.kanji_id = k.id WHERE kc.id > :after ORDER BY kc.id ASC LIMIT :limit",
    { after: Number.isFinite(after) ? after : 0, limit },
  );

  const items = Array.isArray(rows) ? (rows as any[]) : [];
  const nextAfter = items.length ? Number(items[items.length - 1].id) : null;

  res.json({ ok: true, items, nextAfter });
});

processingRouter.get("/vocab/feed", async (req, res) => {
  const after =
    typeof req.query.after === "string" ? Number(req.query.after) : 0;
  const limit = parseLimit(req.query.limit, 50, 200);

  const pool = getPool();
  const [rows] = await pool.query(
    "SELECT id, word, reading, meaning_en, meaning_uz, example_sentence FROM vocabulary WHERE id > :after ORDER BY id ASC LIMIT :limit",
    { after: Number.isFinite(after) ? after : 0, limit },
  );

  const items = Array.isArray(rows) ? (rows as any[]) : [];
  const nextAfter = items.length ? Number(items[items.length - 1].id) : null;

  res.json({ ok: true, items, nextAfter });
});

processingRouter.get("/debug/jobs", async (_req, res) => {
  const pool = getPool();
  try {
    const [rows] = await pool.query(
      "SELECT id, upload_id AS uploadId, chunk_id AS chunkId, status, attempts, next_run_at AS nextRunAt, locked_at AS lockedAt, locked_by AS lockedBy, last_error AS lastError, last_duration_ms AS lastDurationMs, updated_at AS updatedAt FROM chunk_jobs ORDER BY id DESC LIMIT 500",
    );
    res.json({ ok: true, jobs: Array.isArray(rows) ? rows : [] });
  } catch (e) {
    res
      .status(500)
      .json({ detail: "Debug jobs query failed", error: String(e) });
  }
});
