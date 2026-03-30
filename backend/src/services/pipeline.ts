import fs from "node:fs/promises";
import path from "node:path";

import JSZip from "jszip";

import { withTransaction } from "../db/pool.js";
import { log } from "./logger.js";
import { cleanText } from "./textCleaning.js";
import { extractedDir, uploadsDir } from "./paths.js";
import { HardwareChoice, runPythonExtractTool } from "./pythonExtract.js";

export type UploadMode = "kanji" | "vocab";

export type ExtractOptions = {
  sort?: boolean;
  keepHyphens?: boolean;
  textEngine?: string | null;
  hardware?: HardwareChoice;
  pagesSpec?: string | null;
};

type UploadRow = {
  id: string;
  original_filename: string;
  stored_pdf_path: string;
  mode: UploadMode;
  status: string;
  extracted_zip_path: string | null;
};

async function ensureDirs(): Promise<void> {
  await fs.mkdir(uploadsDir(), { recursive: true });
  await fs.mkdir(extractedDir(), { recursive: true });
}

function asBool(v: unknown, fallback: boolean): boolean {
  if (typeof v !== "boolean") return fallback;
  return v;
}

export async function startProcessingPipeline(args: {
  uploadId: string;
  extract?: ExtractOptions;
}): Promise<void> {
  const uploadId = args.uploadId;
  const extract = args.extract ?? {};

  await ensureDirs();

  await log("info", "pipeline.start", { uploadId, data: { extract } });

  const upload = await withTransaction<UploadRow | null>(async (conn) => {
    const [rows] = await conn.query(
      "SELECT id, original_filename, stored_pdf_path, mode, status, extracted_zip_path FROM uploads WHERE id = :id",
      { id: uploadId },
    );
    const first = Array.isArray(rows) ? (rows as any[])[0] : null;
    if (!first) return null;

    await conn.query(
      "UPDATE uploads SET status='extracting', error=NULL WHERE id=:id",
      { id: uploadId },
    );
    return first as UploadRow;
  });

  if (!upload) {
    await log("error", "pipeline.upload_not_found", { uploadId });
    return;
  }

  const pdfPath = upload.stored_pdf_path;
  const zipPath = path.join(extractedDir(), `${uploadId}.zip`);

  const { exitCode, stderr } = await runPythonExtractTool({
    pdfPath,
    outZipPath: zipPath,
    sort: asBool(extract.sort, false),
    keepHyphens: asBool(extract.keepHyphens, false),
    requestId: uploadId,
    textEngine:
      typeof extract.textEngine === "string" ? extract.textEngine : null,
    hardware: extract.hardware ?? "gpu",
    pagesSpec: typeof extract.pagesSpec === "string" ? extract.pagesSpec : null,
  });

  if (exitCode !== 0) {
    await withTransaction(async (conn) => {
      await conn.query(
        "UPDATE uploads SET status='failed', error=:error WHERE id=:id",
        {
          id: uploadId,
          error: stderr || `Extraction failed (exit ${exitCode})`,
        },
      );
    });
    await log("error", "pipeline.extract_failed", {
      uploadId,
      data: { exitCode, stderr },
    });
    return;
  }

  const zipBuf = await fs.readFile(zipPath);
  const zip = await JSZip.loadAsync(zipBuf);

  const pageFiles = Object.keys(zip.files)
    .filter((n) => /^page_\d{4}\.txt$/.test(n))
    .sort();

  const chunks: {
    chunkIndex: number;
    pageNumber: number;
    rawText: string;
    cleanedText: string;
  }[] = [];

  for (let i = 0; i < pageFiles.length; i++) {
    const name = pageFiles[i];
    const file = zip.file(name);
    if (!file) continue;

    const rawText = await file.async("text");
    const cleanedText = cleanText(rawText);

    const pageNumber = Number(name.match(/^page_(\d{4})\.txt$/)?.[1] ?? NaN);

    chunks.push({
      chunkIndex: i,
      pageNumber: Number.isFinite(pageNumber) ? pageNumber : i + 1,
      rawText,
      cleanedText,
    });
  }

  const totalTextLen = chunks.reduce((sum, c) => sum + c.cleanedText.length, 0);
  // eslint-disable-next-line no-console
  console.log("text length:", totalTextLen);

  // eslint-disable-next-line no-console
  console.log("CHUNKS:", chunks.length);

  if (chunks.length === 0 || totalTextLen === 0) {
    throw new Error(
      `Extraction produced empty text (chunks=${chunks.length}, textLen=${totalTextLen})`,
    );
  }

  await withTransaction(async (conn) => {
    await conn.query(
      "UPDATE uploads SET status='extracted', extracted_zip_path=:zipPath, error=NULL WHERE id=:id",
      { id: uploadId, zipPath },
    );

    // Idempotency: clear any previous chunks/jobs for this upload.
    await conn.query("DELETE FROM text_chunks WHERE upload_id=:uploadId", {
      uploadId,
    });

    for (const c of chunks) {
      const [res] = await conn.query(
        "INSERT INTO text_chunks (upload_id, chunk_index, page_number, raw_text, cleaned_text) VALUES (:uploadId, :chunkIndex, :pageNumber, :rawText, :cleanedText)",
        {
          uploadId,
          chunkIndex: c.chunkIndex,
          pageNumber: c.pageNumber,
          rawText: c.rawText,
          cleanedText: c.cleanedText,
        },
      );

      const chunkId = Number((res as any).insertId);
      await conn.query(
        "INSERT INTO chunk_jobs (upload_id, chunk_id, status, attempts, next_run_at) VALUES (:uploadId, :chunkId, 'pending', 0, NOW())",
        { uploadId, chunkId },
      );
    }

    await conn.query("UPDATE uploads SET status='processing' WHERE id=:id", {
      id: uploadId,
    });
  });

  // eslint-disable-next-line no-console
  console.log("JOBS CREATED:", chunks.length);

  await log("info", "pipeline.enqueued", {
    uploadId,
    data: {
      pages: pageFiles.length,
      jobs: chunks.length,
      zipPath,
    },
  });
}
