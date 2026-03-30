import "dotenv/config";

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import cors from "cors";
import express from "express";
import multer from "multer";

import { processingRouter } from "./routes/processing.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function projectRoot(): string {
  // backend/src -> project root
  return path.resolve(__dirname, "..", "..");
}

function defaultVenvPython(): string {
  const root = projectRoot();
  if (process.platform === "win32") {
    return path.join(root, ".venv", "Scripts", "python.exe");
  }
  return path.join(root, ".venv", "bin", "python");
}

function toolScriptPath(): string {
  return path.join(projectRoot(), "tools", "extract_pages_zip.py");
}

type RunResult = {
  exitCode: number;
  stderr: string;
};

type HardwareChoice = "gpu" | "cpu";

type JsonRecord = Record<string, unknown>;

type ProgressEvent = JsonRecord & {
  type: string;
};

function isJsonRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null;
}

function safeSseEventName(name: string): string | null {
  const trimmed = String(name || "").trim();
  if (!trimmed) return null;
  // Keep SSE event names predictable/safe.
  if (!/^[a-zA-Z0-9_-]+$/.test(trimmed)) return null;
  return trimmed;
}

type JobStatus = "running" | "done" | "error";

type ExtractJob = {
  id: string;
  tmpDir: string;
  pdfPath: string;
  zipPath: string;
  stopFilePath: string;
  pagesSpec: string | null;
  status: JobStatus;
  createdAt: number;
  stopRequested?: boolean;
  lastEventAt?: number;
  lastEventType?: string;
  exitCode?: number;
  error?: string;
  progress?: {
    pageDone?: number;
    pageCount?: number;
    selectedMethod?: string | null;
  };
  subscribers: Set<express.Response>;
};

const jobs = new Map<string, ExtractJob>();
const JOB_TTL_MS = 30 * 60 * 1000;

async function cleanupJob(job: ExtractJob): Promise<void> {
  jobs.delete(job.id);
  try {
    await fsp.rm(job.tmpDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

setInterval(() => {
  const now = Date.now();
  for (const job of jobs.values()) {
    if (job.status === "running") continue;
    if (now - job.createdAt > JOB_TTL_MS) {
      void cleanupJob(job);
    }
  }
}, 60_000).unref();

async function runPythonExtractTool(args: {
  pdfPath: string;
  outZipPath: string;
  sort: boolean;
  keepHyphens: boolean;
  requestId: string;
  textEngine: string | null;
  hardware: HardwareChoice;
}): Promise<RunResult> {
  const pythonExe = process.env.PYTHON_EXECUTABLE || defaultVenvPython();
  const script = toolScriptPath();

  if (!fs.existsSync(pythonExe)) {
    return {
      exitCode: 127,
      stderr: `Python executable not found: ${pythonExe}. Run backend\"npm run dev\" once to auto-create .venv, or set PYTHON_EXECUTABLE.`,
    };
  }

  if (!fs.existsSync(script)) {
    return {
      exitCode: 127,
      stderr: `Tool script not found: ${script}`,
    };
  }

  const argv: string[] = [
    "-u",
    script,
    "--pdf",
    args.pdfPath,
    "--out_zip",
    args.outZipPath,
    "--request_id",
    args.requestId,
  ];

  if (args.sort) argv.push("--sort");
  if (args.keepHyphens) argv.push("--keep_hyphens");
  if (args.textEngine) argv.push("--text_engine", args.textEngine);

  return await new Promise<RunResult>((resolve) => {
    const child = spawn(pythonExe, argv, {
      cwd: projectRoot(),
      env: buildPythonEnv({
        hardware: args.hardware,
      }),
      stdio: ["ignore", "ignore", "pipe"],
    });

    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });

    child.on("error", (err) => {
      resolve({ exitCode: 1, stderr: String(err) });
    });

    child.on("close", (code) => {
      resolve({ exitCode: code ?? 1, stderr: stderr.trim() });
    });
  });
}

function sseSend(res: express.Response, event: string, data: unknown): void {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function broadcast(job: ExtractJob, event: string, data: unknown): void {
  for (const res of job.subscribers) {
    try {
      sseSend(res, event, data);
    } catch {
      job.subscribers.delete(res);
    }
  }
}

function endSubscribers(job: ExtractJob): void {
  for (const res of job.subscribers) {
    try {
      res.end();
    } catch {
      // ignore
    }
  }
  job.subscribers.clear();
}

function startPythonExtractJob(args: {
  job: ExtractJob;
  sort: boolean;
  keepHyphens: boolean;
  textEngine: string | null;
  hardware: HardwareChoice;
}): void {
  const pythonExe = process.env.PYTHON_EXECUTABLE || defaultVenvPython();
  const script = toolScriptPath();

  const argv: string[] = [
    "-u",
    script,
    "--pdf",
    args.job.pdfPath,
    "--out_zip",
    args.job.zipPath,
    "--request_id",
    args.job.id,
    "--progress_jsonl",
    "--stop_file",
    args.job.stopFilePath,
  ];
  if (args.sort) argv.push("--sort");
  if (args.keepHyphens) argv.push("--keep_hyphens");
  if (args.textEngine) argv.push("--text_engine", args.textEngine);
  if (args.job.pagesSpec) {
    argv.push("--pages", args.job.pagesSpec);
  }

  const child = spawn(pythonExe, argv, {
    cwd: projectRoot(),
    env: buildPythonEnv({ hardware: args.hardware }),
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stderr = "";
  let stdoutBuf = "";

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdoutBuf += chunk;
    while (true) {
      const idx = stdoutBuf.indexOf("\n");
      if (idx < 0) break;
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (!isJsonRecord(parsed)) continue;
        const typeVal = parsed.type;
        if (typeof typeVal !== "string") continue;
        const eventName = safeSseEventName(typeVal);
        if (!eventName) continue;

        const evt = parsed as ProgressEvent;
        args.job.lastEventAt = Date.now();
        args.job.lastEventType = eventName;

        // Keep a compact “last known” progress snapshot for late SSE subscribers.
        if (eventName === "start") {
          const pageCount =
            typeof evt.page_count === "number" ? evt.page_count : undefined;
          if (pageCount !== undefined) {
            args.job.progress = {
              ...args.job.progress,
              pageCount,
            };
          }
        } else if (eventName === "progress") {
          const pageDone =
            typeof evt.page_done === "number" ? evt.page_done : undefined;
          const pageCount =
            typeof evt.page_count === "number" ? evt.page_count : undefined;
          const selectedMethod =
            typeof evt.selected_method === "string" ||
            evt.selected_method === null
              ? (evt.selected_method as string | null)
              : undefined;

          args.job.progress = {
            ...args.job.progress,
            pageDone: pageDone ?? args.job.progress?.pageDone,
            pageCount: pageCount ?? args.job.progress?.pageCount,
            selectedMethod: selectedMethod ?? args.job.progress?.selectedMethod,
          };
        } else if (eventName === "stage") {
          const pageDone =
            typeof evt.page_done === "number" ? evt.page_done : undefined;
          const pageCount =
            typeof evt.page_count === "number" ? evt.page_count : undefined;
          const method =
            typeof evt.method === "string" ? evt.method : undefined;
          args.job.progress = {
            ...args.job.progress,
            pageDone: pageDone ?? args.job.progress?.pageDone,
            pageCount: pageCount ?? args.job.progress?.pageCount,
            selectedMethod: method ?? args.job.progress?.selectedMethod,
          };
        }

        broadcast(args.job, eventName, evt);
      } catch {
        // ignore non-JSON lines
      }
    }
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  child.on("error", (err) => {
    args.job.status = "error";
    args.job.exitCode = 1;
    args.job.error = String(err);
    broadcast(args.job, "done", { ok: false, error: args.job.error });
    endSubscribers(args.job);
  });

  child.on("close", (code) => {
    args.job.exitCode = code ?? 1;
    if ((code ?? 1) === 0) {
      args.job.status = "done";
      broadcast(args.job, "done", {
        ok: true,
        stopped: !!args.job.stopRequested,
      });
      endSubscribers(args.job);
      return;
    }

    args.job.status = "error";
    args.job.error = stderr.trim() || "Unknown error";
    broadcast(args.job, "done", {
      ok: false,
      exitCode: args.job.exitCode,
      error: args.job.error,
    });
    endSubscribers(args.job);
  });
}

function parseBool(value: unknown, defaultValue = false): boolean {
  if (typeof value !== "string") return defaultValue;
  return value === "true" || value === "1";
}

function parseHardware(
  value: unknown,
  defaultValue: HardwareChoice = "gpu",
): HardwareChoice {
  if (typeof value !== "string") return defaultValue;
  const v = value.trim().toLowerCase();
  if (!v) return defaultValue;
  if (v === "cpu") return "cpu";
  if (v === "gpu" || v === "cuda") return "gpu";
  return defaultValue;
}

function buildPythonEnv(opts: { hardware: HardwareChoice }): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PYTHONIOENCODING: "utf-8",
  };

  // Hardware acceleration knobs (primarily for PaddleOCR).
  env.PADDLEOCR_USE_GPU = opts.hardware === "gpu" ? "1" : "0";
  env.PADDLEOCR_ENABLE_MKLDNN = opts.hardware === "gpu" ? "1" : "0";
  env.PADDLEOCR_PRECISION = opts.hardware === "gpu" ? "fp16" : "fp32";

  if (opts.hardware === "gpu") {
    // RTX 3050 (4GB) friendly defaults.
    env.PADDLEOCR_GPU_MEM_MB = env.PADDLEOCR_GPU_MEM_MB || "2000";
    env.PADDLEOCR_REC_BATCH_NUM = env.PADDLEOCR_REC_BATCH_NUM || "10";
  }

  // Generic info (best-effort; Python can ignore it).
  env.OCR_HARDWARE = opts.hardware;

  return env;
}

const app = express();

app.use(express.json({ limit: "2mb" }));

const port = Number(process.env.PORT || "8000");
const corsOrigin = (process.env.CORS_ORIGIN || "http://localhost:3000")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

app.use(
  cors({
    origin: corsOrigin.length ? corsOrigin : true,
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Content-Type"],
    exposedHeaders: ["Content-Disposition"],
  }),
);

// New processing API (MySQL + worker-based pipeline)
app.use(processingRouter);

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 50 * 1024 * 1024,
  },
});

app.post("/extract", upload.single("file"), async (req, res) => {
  const sort = parseBool(req.query.sort, false);
  const keepHyphens = parseBool(req.query.keep_hyphens, false);
  const hardware = parseHardware(req.query.hardware, "gpu");
  const textEngine =
    typeof req.query.text_engine === "string" && req.query.text_engine.trim()
      ? req.query.text_engine.trim()
      : null;

  if (!req.file) {
    res.status(400).json({ detail: "Missing file field: file" });
    return;
  }

  const requestId = randomUUID();
  const tmpDir = await fsp.mkdtemp(
    path.join(os.tmpdir(), `kanjiscroll-${requestId}-`),
  );
  const pdfPath = path.join(tmpDir, "input.pdf");
  const zipPath = path.join(tmpDir, "pages_text.zip");

  const cleanup = async () => {
    try {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  };

  try {
    await fsp.writeFile(pdfPath, req.file.buffer);

    const { exitCode, stderr } = await runPythonExtractTool({
      pdfPath,
      outZipPath: zipPath,
      sort,
      keepHyphens,
      requestId,
      textEngine,
      hardware,
    });

    if (exitCode !== 0) {
      res.status(500).json({
        detail: "Extraction failed",
        exitCode,
        error: stderr || "Unknown error",
      });
      return;
    }

    res.setHeader("Content-Type", "application/zip");
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="pdf_pages_text.zip"',
    );
    res.setHeader("X-Request-ID", requestId);

    const stream = fs.createReadStream(zipPath);
    stream.on("error", async () => {
      await cleanup();
      if (!res.headersSent) {
        res.status(500).json({ detail: "Failed to read output ZIP" });
      } else {
        res.end();
      }
    });

    res.on("finish", cleanup);
    stream.pipe(res);
  } catch (e) {
    await cleanup();
    const message = e instanceof Error ? e.message : "Unknown error";
    res.status(500).json({ detail: message });
  }
});

app.post("/extract/start", upload.single("file"), async (req, res) => {
  const sort = parseBool(req.query.sort, false);
  const keepHyphens = parseBool(req.query.keep_hyphens, false);
  const hardware = parseHardware(req.query.hardware, "gpu");
  const textEngine =
    typeof req.query.text_engine === "string" && req.query.text_engine.trim()
      ? req.query.text_engine.trim()
      : null;
  const pagesSpec =
    typeof req.query.pages === "string" && req.query.pages.trim()
      ? req.query.pages.trim()
      : null;

  if (!req.file) {
    res.status(400).json({ detail: "Missing file field: file" });
    return;
  }

  const requestId = randomUUID();
  const tmpDir = await fsp.mkdtemp(
    path.join(os.tmpdir(), `kanjiscroll-${requestId}-`),
  );
  const pdfPath = path.join(tmpDir, "input.pdf");
  const zipPath = path.join(tmpDir, "pages_text.zip");
  const stopFilePath = path.join(tmpDir, "STOP");

  await fsp.writeFile(pdfPath, req.file.buffer);

  const job: ExtractJob = {
    id: requestId,
    tmpDir,
    pdfPath,
    zipPath,
    stopFilePath,
    pagesSpec,
    status: "running",
    createdAt: Date.now(),
    subscribers: new Set(),
  };
  jobs.set(requestId, job);

  startPythonExtractJob({
    job,
    sort,
    keepHyphens,
    textEngine,
    hardware,
  });

  res.json({ requestId });
});

app.post("/extract/:id/stop", async (req, res) => {
  const id = String(req.params.id || "");
  const job = jobs.get(id);
  if (!job) {
    res.status(404).json({ detail: "Job not found" });
    return;
  }
  if (job.status !== "running") {
    res.status(409).json({ detail: "Job is not running" });
    return;
  }

  job.stopRequested = true;
  try {
    await fsp.writeFile(job.stopFilePath, "stop\n", { encoding: "utf8" });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Unknown error";
    res.status(500).json({ detail: `Failed to request stop: ${message}` });
    return;
  }

  res.json({ ok: true });
});

app.get("/extract/:id/events", (req, res) => {
  const id = String(req.params.id || "");
  const job = jobs.get(id);
  if (!job) {
    res.status(404).json({ detail: "Job not found" });
    return;
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  // Helps avoid proxy buffering in some deployments.
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  if (job.status === "done") {
    sseSend(res, "done", { ok: true });
    res.end();
    return;
  }
  if (job.status === "error") {
    sseSend(res, "done", { ok: false, error: job.error ?? "Unknown error" });
    res.end();
    return;
  }

  job.subscribers.add(res);

  // Send last known progress immediately.
  if (job.progress?.pageCount) {
    sseSend(res, "progress", {
      type: "progress",
      page_done: job.progress.pageDone ?? 0,
      page_count: job.progress.pageCount,
      selected_method: job.progress.selectedMethod ?? null,
    });
  }

  const heartbeatMs = Number(process.env.SSE_HEARTBEAT_MS || "1500");
  const sendHeartbeat = () => {
    if (job.status !== "running") return;
    const now = Date.now();
    sseSend(res, "heartbeat", {
      type: "heartbeat",
      elapsed_ms: now - job.createdAt,
      since_last_event_ms: job.lastEventAt ? now - job.lastEventAt : null,
      last_event_type: job.lastEventType ?? null,
      page_done: job.progress?.pageDone ?? 0,
      page_count: job.progress?.pageCount ?? null,
      selected_method: job.progress?.selectedMethod ?? null,
      stop_requested: !!job.stopRequested,
    });
  };

  // Send one immediately so the UI can show liveness even if OCR is slow.
  sendHeartbeat();

  const heartbeatTimer = setInterval(sendHeartbeat, heartbeatMs);
  heartbeatTimer.unref?.();

  const cleanup = () => {
    clearInterval(heartbeatTimer);
    job.subscribers.delete(res);
  };

  req.on("close", cleanup);
  res.on("close", cleanup);
});

app.get("/extract/:id/result", async (req, res) => {
  const id = String(req.params.id || "");
  const job = jobs.get(id);
  if (!job) {
    res.status(404).json({ detail: "Job not found" });
    return;
  }

  if (job.status === "running") {
    res.status(409).json({ detail: "Not ready" });
    return;
  }
  if (job.status === "error") {
    res.status(500).json({
      detail: "Extraction failed",
      exitCode: job.exitCode ?? 1,
      error: job.error ?? "Unknown error",
    });
    return;
  }

  res.setHeader("Content-Type", "application/zip");
  res.setHeader(
    "Content-Disposition",
    'attachment; filename="pdf_pages_text.zip"',
  );
  res.setHeader("X-Request-ID", job.id);

  const stream = fs.createReadStream(job.zipPath);
  stream.on("error", async () => {
    if (!res.headersSent) {
      res.status(500).json({ detail: "Failed to read output ZIP" });
    } else {
      res.end();
    }
    await cleanupJob(job);
  });

  res.on("finish", async () => {
    await cleanupJob(job);
  });

  stream.pipe(res);
});

app.listen(port, () => {
  // eslint-disable-next-line no-console
  console.log(`Backend listening on http://127.0.0.1:${port}`);
});
