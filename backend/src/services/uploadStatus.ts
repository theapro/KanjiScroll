import { withConnection } from "../db/pool.js";

export async function refreshUploadStatus(uploadId: string): Promise<void> {
  await withConnection(async (conn) => {
    const [rows] = await conn.query(
      "SELECT status, COUNT(*) AS n FROM chunk_jobs WHERE upload_id=:id GROUP BY status",
      { id: uploadId },
    );

    const counts: Record<string, number> = {
      pending: 0,
      processing: 0,
      completed: 0,
      failed: 0,
    };
    if (Array.isArray(rows)) {
      for (const r of rows as any[]) {
        const s = String(r.status);
        const n = Number(r.n ?? 0);
        if (s in counts) counts[s] = n;
      }
    }

    const total =
      counts.pending + counts.processing + counts.completed + counts.failed;
    if (total === 0) return;

    const allFinished = counts.pending + counts.processing === 0;
    const newStatus = allFinished
      ? counts.failed > 0
        ? "failed"
        : "completed"
      : "processing";
    const errorText =
      newStatus === "failed"
        ? `Some jobs failed (${counts.failed}/${total})`
        : null;

    // If extraction fails, there will be no jobs, and we return above (total===0).
    // So it's safe to keep the upload status in sync with job outcomes even after
    // an upload was previously marked failed.
    await conn.query(
      "UPDATE uploads SET status=:status, error=:error WHERE id=:id",
      { id: uploadId, status: newStatus, error: errorText },
    );
  });
}
