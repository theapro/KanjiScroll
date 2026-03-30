import { withConnection, withTransaction } from "../db/pool.js";

export type JobStatus = "pending" | "processing" | "completed" | "failed";
export type UploadMode = "kanji" | "vocab";

export type ClaimedJob = {
  jobId: number;
  uploadId: string;
  chunkId: number;
  status: JobStatus;
  attempts: number;
  nextRunAt: string;
  lockedAt: string | null;
  lockedBy: string | null;

  pageNumber: number | null;
  rawText: string;
  cleanedText: string;
  mode: UploadMode;
};

export function computeBackoffMs(attempts: number): number {
  if (attempts <= 1) return 60_000;
  if (attempts === 2) return 5 * 60_000;
  return 15 * 60_000;
}

export async function rescueStaleProcessingJobs(args: {
  lockTtlMs: number;
}): Promise<number> {
  const ttlSec = Math.max(60, Math.floor(args.lockTtlMs / 1000));

  return await withConnection(async (conn) => {
    const [res] = await conn.query(
      "UPDATE chunk_jobs SET status='failed', locked_at=NULL, locked_by=NULL, next_run_at=NOW(), last_error=CONCAT('stale_lock: ', COALESCE(last_error,'')) WHERE status='processing' AND locked_at IS NOT NULL AND TIMESTAMPDIFF(SECOND, locked_at, NOW()) > :ttlSec",
      { ttlSec },
    );

    const affected = Number((res as any).affectedRows ?? 0);
    return Number.isFinite(affected) ? affected : 0;
  });
}

export async function claimNextJob(args: {
  workerId: string;
}): Promise<ClaimedJob | null> {
  return await withTransaction(async (conn) => {
    // MySQL-safe job claiming (works without SKIP LOCKED).
    // Atomically lock one eligible job.
    const [updateRes] = await conn.query(
      "UPDATE chunk_jobs SET status='processing', locked_at=NOW(), locked_by=:workerId, attempts=attempts+1 WHERE status IN ('pending','failed') AND next_run_at <= NOW() AND (locked_at IS NULL OR TIMESTAMPDIFF(SECOND, locked_at, NOW()) > 1800) ORDER BY CASE WHEN status='pending' THEN 0 ELSE 1 END ASC, next_run_at ASC, id ASC LIMIT 1",
      { workerId: args.workerId },
    );

    const affected = Number((updateRes as any).affectedRows ?? 0);
    if (!Number.isFinite(affected) || affected <= 0) {
      return null;
    }

    // Fetch the job we just locked.
    const [idRows] = await conn.query(
      "SELECT id FROM chunk_jobs WHERE locked_by=:workerId AND status='processing' ORDER BY locked_at DESC, id DESC LIMIT 1",
      { workerId: args.workerId },
    );

    const first = Array.isArray(idRows) ? (idRows as any[])[0] : null;
    if (!first) return null;

    const jobId = Number(first.id);
    if (!Number.isFinite(jobId)) return null;

    const [jobRows] = await conn.query(
      "SELECT j.id AS jobId, j.upload_id AS uploadId, j.chunk_id AS chunkId, j.status, j.attempts, j.next_run_at AS nextRunAt, j.locked_at AS lockedAt, j.locked_by AS lockedBy, c.page_number AS pageNumber, c.raw_text AS rawText, c.cleaned_text AS cleanedText, u.mode AS mode FROM chunk_jobs j JOIN text_chunks c ON j.chunk_id = c.id JOIN uploads u ON j.upload_id = u.id WHERE j.id = :id",
      { id: jobId },
    );

    const job = Array.isArray(jobRows) ? (jobRows as any[])[0] : null;
    if (!job) return null;

    return job as ClaimedJob;
  });
}
