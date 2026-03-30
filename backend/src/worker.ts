import "dotenv/config";

import os from "node:os";

import { log } from "./services/logger.js";
import { processClaimedJob } from "./services/jobProcessing.js";
import { claimNextJob, rescueStaleProcessingJobs } from "./services/queue.js";
import { refreshUploadStatus } from "./services/uploadStatus.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toInt(value: string | undefined, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}

const workerId =
  process.env.WORKER_ID?.trim() || ""
    ? String(process.env.WORKER_ID).trim()
    : `${os.hostname()}-${process.pid}`;

const pollMs = toInt(process.env.WORKER_POLL_MS, 1500);
const lockTtlMs = toInt(process.env.JOB_LOCK_TTL_MS, 30 * 60_000);

// eslint-disable-next-line no-console
console.log("WORKER START");

await log("info", "worker.start", { data: { workerId, pollMs, lockTtlMs } });

let lastRescueAt = 0;

while (true) {
  try {
    const now = Date.now();
    if (now - lastRescueAt > 60_000) {
      lastRescueAt = now;
      const rescued = await rescueStaleProcessingJobs({ lockTtlMs });
      if (rescued > 0) {
        await log("warn", "worker.rescued_stale_jobs", {
          data: { rescued, lockTtlMs },
        });
      }
    }

    const job = await claimNextJob({ workerId });
    if (!job) {
      await sleep(pollMs);
      continue;
    }

    // eslint-disable-next-line no-console
    console.log("PROCESSING JOB:", job.jobId);

    await processClaimedJob(job);
    await refreshUploadStatus(job.uploadId);
  } catch (e) {
    await log("error", "worker.loop_error", { data: { error: String(e) } });
    await sleep(Math.max(500, pollMs));
  }
}
