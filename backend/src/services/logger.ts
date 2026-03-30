import { getPool } from "../db/pool.js";

export type LogLevel = "debug" | "info" | "warn" | "error";

export type LogContext = {
  uploadId?: string | null;
  jobId?: number | null;
  data?: unknown;
};

function nowIso(): string {
  return new Date().toISOString();
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return '"[unserializable]"';
  }
}

export async function log(
  level: LogLevel,
  message: string,
  ctx: LogContext = {},
): Promise<void> {
  const line = {
    ts: nowIso(),
    level,
    message,
    uploadId: ctx.uploadId ?? null,
    jobId: ctx.jobId ?? null,
    data: ctx.data ?? null,
  };

  // Console first (never fail on DB).
  // eslint-disable-next-line no-console
  console.log(safeJson(line));

  try {
    const pool = getPool();
    await pool.query(
      "INSERT INTO job_logs (upload_id, job_id, level, message, data) VALUES (:uploadId, :jobId, :level, :message, :data)",
      {
        uploadId: ctx.uploadId ?? null,
        jobId: ctx.jobId ?? null,
        level,
        message,
        data: ctx.data ? JSON.stringify(ctx.data) : null,
      },
    );
  } catch {
    // ignore DB logging errors
  }
}
