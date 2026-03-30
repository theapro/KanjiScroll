"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

type UploadMode = "kanji" | "vocab";

type UploadResponse = {
  uploadId?: string;
};

type ProcessStartResponse = {
  ok?: boolean;
  uploadId?: string;
};

type JobCounts = {
  pending: number;
  processing: number;
  completed: number;
  failed: number;
};

type UploadRow = {
  id: string;
  original_filename: string;
  mode: UploadMode;
  status: string;
  extracted_zip_path?: string | null;
  error?: string | null;
  created_at?: string;
  updated_at?: string;
};

type JobRow = {
  id: number;
  status: string;
  attempts: number;
  next_run_at?: string;
  locked_at?: string | null;
  locked_by?: string | null;
  last_error?: string | null;
  last_duration_ms?: number | null;
  last_cleaned_text?: string | null;
  last_ai_raw_response?: string | null;
  last_ai_parsed_json?: string | null;
  last_extracted_combinations?: string | null;
  updated_at?: string;
};

type LogRow = {
  id: number;
  level: "debug" | "info" | "warn" | "error";
  message: string;
  data?: unknown;
  upload_id?: string | null;
  job_id?: number | null;
  created_at?: string;
};

type StatusResponse = {
  ok?: boolean;
  upload?: UploadRow;
  jobCounts?: Partial<JobCounts>;
  jobs?: JobRow[];
  logs?: LogRow[];
  detail?: string;
  error?: string;
};

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null) return null;
  return value as Record<string, unknown>;
}

function getErrorDetail(value: unknown): string | null {
  const record = asRecord(value);
  if (!record) return null;

  const detail = record["detail"];
  if (typeof detail === "string" && detail.trim()) return detail;

  const error = record["error"];
  if (typeof error === "string" && error.trim()) return error;

  return null;
}

function formatDateTime(value: string | undefined | null): string {
  if (!value) return "-";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleString();
}

function modeLabel(mode: UploadMode): string {
  return mode === "kanji" ? "Kanji" : "Vocabulary";
}

export default function Home() {
  const apiBaseUrl = useMemo(() => {
    return process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://127.0.0.1:8000";
  }, []);

  const [file, setFile] = useState<File | null>(null);
  const [mode, setMode] = useState<UploadMode>("kanji");
  const [uploadId, setUploadId] = useState<string | null>(null);
  const [statusData, setStatusData] = useState<StatusResponse | null>(null);

  const [error, setError] = useState<string | null>(null);

  const [selectedJobId, setSelectedJobId] = useState<number | null>(null);
  const pollTimer = useRef<number | null>(null);

  const jobCounts: JobCounts = useMemo(() => {
    const jc = statusData?.jobCounts ?? {};
    return {
      pending: Number(jc.pending ?? 0) || 0,
      processing: Number(jc.processing ?? 0) || 0,
      completed: Number(jc.completed ?? 0) || 0,
      failed: Number(jc.failed ?? 0) || 0,
    };
  }, [statusData]);

  const selectedJob: JobRow | null = useMemo(() => {
    const jobs = statusData?.jobs ?? [];
    if (!selectedJobId) return null;
    return jobs.find((j) => Number(j.id) === selectedJobId) ?? null;
  }, [statusData, selectedJobId]);

  const refreshStatus = useCallback(
    async (nextUploadId?: string): Promise<void> => {
      const id = (nextUploadId ?? uploadId ?? "").trim();
      if (!id) return;

      try {
        const url = new URL("/status", apiBaseUrl);
        url.searchParams.set("uploadId", id);
        const res = await fetch(url.toString());
        const text = await res.text();
        const data = safeJsonParse(text);
        if (!res.ok) {
          const msg = getErrorDetail(data) ?? `HTTP ${res.status}`;
          throw new Error(msg);
        }
        setStatusData((data as StatusResponse) ?? null);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [apiBaseUrl, uploadId],
  );

  async function uploadAndStart(): Promise<void> {
    if (!file) return;

    setError(null);
    setStatusData(null);
    setSelectedJobId(null);

    try {
      const form = new FormData();
      form.append("file", file);
      form.append("mode", mode);

      const uploadUrl = new URL("/upload", apiBaseUrl);
      const uploadRes = await fetch(uploadUrl.toString(), {
        method: "POST",
        body: form,
      });

      const uploadText = await uploadRes.text();
      const uploadJson = safeJsonParse(uploadText);

      if (!uploadRes.ok) {
        const msg = getErrorDetail(uploadJson) ?? `HTTP ${uploadRes.status}`;
        throw new Error(msg);
      }

      const newUploadId =
        typeof uploadJson === "object" && uploadJson !== null
          ? String((uploadJson as UploadResponse).uploadId ?? "")
          : "";
      if (!newUploadId) throw new Error("Backend did not return uploadId");

      setUploadId(newUploadId);

      const startUrl = new URL("/process/start", apiBaseUrl);
      const startRes = await fetch(startUrl.toString(), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uploadId: newUploadId }),
      });

      const startText = await startRes.text();
      const startJson = safeJsonParse(startText);

      if (!startRes.ok) {
        const msg = getErrorDetail(startJson) ?? `HTTP ${startRes.status}`;
        throw new Error(msg);
      }

      const ok =
        typeof startJson === "object" && startJson !== null
          ? Boolean((startJson as ProcessStartResponse).ok ?? true)
          : true;
      if (!ok) throw new Error("Failed to start processing");

      await refreshStatus(newUploadId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  useEffect(() => {
    if (!uploadId) return;

    const stop = () => {
      if (pollTimer.current !== null) {
        window.clearInterval(pollTimer.current);
        pollTimer.current = null;
      }
    };

    stop();
    pollTimer.current = window.setInterval(() => {
      void refreshStatus();
    }, 2000);

    return stop;
  }, [uploadId, refreshStatus]);

  const upload = statusData?.upload ?? null;

  const isTerminal =
    upload?.status === "completed" || upload?.status === "failed";

  const feedHref = upload?.mode
    ? `/feed?mode=${encodeURIComponent(upload.mode)}`
    : `/feed?mode=${mode}`;

  return (
    <div className="flex flex-col flex-1 items-center justify-center bg-zinc-50 font-sans dark:bg-black">
      <main className="flex w-full max-w-4xl flex-col gap-6 rounded-2xl bg-white p-8 shadow-sm dark:bg-black">
        <div className="flex flex-col gap-1">
          <h1 className="text-2xl font-semibold tracking-tight text-black dark:text-zinc-50">
            KanjiScroll
          </h1>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            Upload PDF → AI parse (Qwen) → MySQL → Scroll feed
          </p>
        </div>

        <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
          <section className="flex flex-col gap-4 rounded-2xl border border-zinc-200 bg-zinc-50 p-5 dark:border-zinc-800 dark:bg-zinc-950/40">
            <div className="flex items-center justify-between gap-3">
              <div className="text-sm font-medium text-zinc-900 dark:text-zinc-100">
                Upload
              </div>
              <div className="text-xs text-zinc-600 dark:text-zinc-400">
                Backend: {apiBaseUrl}
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <label className="text-sm font-medium text-zinc-900 dark:text-zinc-100">
                Type
              </label>
              <select
                value={mode}
                onChange={(e) => setMode(e.target.value as UploadMode)}
                className="h-10 w-full rounded-lg border border-zinc-200 bg-white px-3 text-sm text-zinc-800 dark:border-zinc-800 dark:bg-black dark:text-zinc-100"
              >
                <option value="kanji">Kanji</option>
                <option value="vocab">Vocabulary</option>
              </select>
              <div className="text-xs text-zinc-600 dark:text-zinc-400">
                Kanji mode extracts combinations from example sentences.
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <label className="text-sm font-medium text-zinc-900 dark:text-zinc-100">
                PDF file
              </label>
              <input
                type="file"
                accept="application/pdf"
                onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                className="block w-full text-sm text-zinc-700 file:mr-4 file:rounded-lg file:border-0 file:bg-zinc-900 file:px-4 file:py-2 file:text-sm file:font-medium file:text-white hover:file:bg-zinc-800 dark:text-zinc-300 dark:file:bg-zinc-100 dark:file:text-zinc-900 dark:hover:file:bg-zinc-200"
              />
            </div>

            <div className="flex gap-2">
              <button
                type="button"
                onClick={uploadAndStart}
                disabled={!file}
                className="inline-flex h-11 flex-1 items-center justify-center rounded-xl bg-zinc-900 px-4 text-sm font-medium text-white transition-colors hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-60 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
              >
                Upload & Start
              </button>
              <Link
                href={feedHref}
                className="inline-flex h-11 items-center justify-center rounded-xl border border-zinc-200 bg-white px-4 text-sm font-medium text-zinc-900 transition-colors hover:bg-zinc-50 dark:border-zinc-800 dark:bg-black dark:text-zinc-100 dark:hover:bg-zinc-950/40"
              >
                Open Feed
              </Link>
            </div>

            {error ? (
              <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-200">
                Error: {error}
              </div>
            ) : null}

            {uploadId ? (
              <div className="rounded-xl border border-zinc-200 bg-white p-3 text-xs text-zinc-700 dark:border-zinc-800 dark:bg-black dark:text-zinc-300">
                <div>uploadId: {uploadId}</div>
                <div>
                  type:{" "}
                  {upload?.mode ? modeLabel(upload.mode) : modeLabel(mode)}
                </div>
                <div>status: {upload?.status ?? "-"}</div>
                <div>updated: {formatDateTime(upload?.updated_at ?? null)}</div>
              </div>
            ) : null}
          </section>

          <section className="flex flex-col gap-4 rounded-2xl border border-zinc-200 bg-zinc-50 p-5 dark:border-zinc-800 dark:bg-zinc-950/40">
            <div className="flex items-center justify-between">
              <div className="text-sm font-medium text-zinc-900 dark:text-zinc-100">
                Status
              </div>
              <button
                type="button"
                onClick={() => void refreshStatus()}
                disabled={!uploadId}
                className="inline-flex h-9 items-center justify-center rounded-lg border border-zinc-200 bg-white px-3 text-xs font-medium text-zinc-900 transition-colors hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-60 dark:border-zinc-800 dark:bg-black dark:text-zinc-100 dark:hover:bg-zinc-950/40"
              >
                Refresh
              </button>
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs">
              <div className="rounded-xl border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-black">
                <div className="text-zinc-500 dark:text-zinc-400">pending</div>
                <div className="text-lg font-semibold text-zinc-900 dark:text-zinc-100">
                  {jobCounts.pending}
                </div>
              </div>
              <div className="rounded-xl border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-black">
                <div className="text-zinc-500 dark:text-zinc-400">
                  processing
                </div>
                <div className="text-lg font-semibold text-zinc-900 dark:text-zinc-100">
                  {jobCounts.processing}
                </div>
              </div>
              <div className="rounded-xl border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-black">
                <div className="text-zinc-500 dark:text-zinc-400">
                  completed
                </div>
                <div className="text-lg font-semibold text-zinc-900 dark:text-zinc-100">
                  {jobCounts.completed}
                </div>
              </div>
              <div className="rounded-xl border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-black">
                <div className="text-zinc-500 dark:text-zinc-400">
                  failed (retry)
                </div>
                <div className="text-lg font-semibold text-zinc-900 dark:text-zinc-100">
                  {jobCounts.failed}
                </div>
              </div>
            </div>

            {upload?.error ? (
              <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-200">
                Upload error: {upload.error}
              </div>
            ) : null}

            {isTerminal ? (
              <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-800 dark:border-emerald-900/50 dark:bg-emerald-950/30 dark:text-emerald-200">
                {upload?.status === "completed"
                  ? "Processing completed."
                  : "Upload failed."}
              </div>
            ) : null}
          </section>
        </div>

        <section className="grid grid-cols-1 gap-6 md:grid-cols-2">
          <div className="flex flex-col gap-3">
            <div className="text-sm font-medium text-zinc-900 dark:text-zinc-100">
              Jobs (latest)
            </div>
            <div className="rounded-2xl border border-zinc-200 bg-zinc-50 p-3 dark:border-zinc-800 dark:bg-zinc-950/40">
              <div className="max-h-80 overflow-auto">
                <table className="w-full text-left text-xs">
                  <thead className="text-zinc-500 dark:text-zinc-400">
                    <tr>
                      <th className="py-2 pr-2">id</th>
                      <th className="py-2 pr-2">status</th>
                      <th className="py-2 pr-2">attempts</th>
                      <th className="py-2 pr-2">next</th>
                    </tr>
                  </thead>
                  <tbody className="text-zinc-800 dark:text-zinc-200">
                    {(statusData?.jobs ?? []).map((j) => {
                      const isSelected = selectedJobId === Number(j.id);
                      return (
                        <tr
                          key={j.id}
                          className={
                            "cursor-pointer border-t border-zinc-200 hover:bg-white dark:border-zinc-800 dark:hover:bg-black " +
                            (isSelected ? "bg-white dark:bg-black" : "")
                          }
                          onClick={() => setSelectedJobId(Number(j.id))}
                        >
                          <td className="py-2 pr-2 font-mono">{j.id}</td>
                          <td className="py-2 pr-2">{j.status}</td>
                          <td className="py-2 pr-2">{j.attempts}</td>
                          <td className="py-2 pr-2">
                            {formatDateTime(j.next_run_at ?? null)}
                          </td>
                        </tr>
                      );
                    })}
                    {(statusData?.jobs?.length ?? 0) === 0 ? (
                      <tr>
                        <td
                          className="py-3 text-zinc-500 dark:text-zinc-400"
                          colSpan={4}
                        >
                          No jobs yet.
                        </td>
                      </tr>
                    ) : null}
                  </tbody>
                </table>
              </div>
            </div>
          </div>

          <div className="flex flex-col gap-3">
            <div className="text-sm font-medium text-zinc-900 dark:text-zinc-100">
              Logs
            </div>
            <div className="rounded-2xl border border-zinc-200 bg-zinc-50 p-3 dark:border-zinc-800 dark:bg-zinc-950/40">
              <div className="max-h-80 overflow-auto font-mono text-[11px] leading-4">
                {(statusData?.logs ?? []).map((l) => {
                  const levelClass =
                    l.level === "error"
                      ? "text-red-700 dark:text-red-200"
                      : l.level === "warn"
                        ? "text-amber-700 dark:text-amber-200"
                        : "text-zinc-700 dark:text-zinc-300";
                  return (
                    <div
                      key={l.id}
                      className={`border-b border-zinc-200 py-2 dark:border-zinc-800 ${levelClass}`}
                    >
                      <div>
                        <span className="text-zinc-500 dark:text-zinc-400">
                          [{formatDateTime(l.created_at ?? null)}]
                        </span>{" "}
                        <span className="font-semibold">{l.level}</span>{" "}
                        <span>{l.message}</span>
                        {l.job_id ? (
                          <span className="text-zinc-500 dark:text-zinc-400">
                            {" "}
                            • job {l.job_id}
                          </span>
                        ) : null}
                      </div>
                      {l.data ? (
                        <pre className="mt-1 whitespace-pre-wrap text-zinc-600 dark:text-zinc-400">
                          {typeof l.data === "string"
                            ? l.data
                            : JSON.stringify(l.data, null, 2)}
                        </pre>
                      ) : null}
                    </div>
                  );
                })}
                {(statusData?.logs?.length ?? 0) === 0 ? (
                  <div className="py-3 text-zinc-500 dark:text-zinc-400">
                    No logs yet.
                  </div>
                ) : null}
              </div>
            </div>
          </div>
        </section>

        <details className="rounded-2xl border border-zinc-200 bg-zinc-50 p-5 text-xs text-zinc-700 dark:border-zinc-800 dark:bg-zinc-950/40 dark:text-zinc-300">
          <summary className="cursor-pointer select-none text-sm font-medium text-zinc-900 dark:text-zinc-100">
            Debug (selected job)
          </summary>
          <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
            <div className="flex flex-col gap-2">
              <div className="text-xs font-medium text-zinc-900 dark:text-zinc-100">
                Job info
              </div>
              <div className="rounded-xl border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-black">
                <div>jobId: {selectedJob?.id ?? "-"}</div>
                <div>status: {selectedJob?.status ?? "-"}</div>
                <div>attempts: {selectedJob?.attempts ?? "-"}</div>
                <div>
                  next_run_at:{" "}
                  {formatDateTime(selectedJob?.next_run_at ?? null)}
                </div>
                <div>last_error: {selectedJob?.last_error ?? "-"}</div>
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <div className="text-xs font-medium text-zinc-900 dark:text-zinc-100">
                Extracted combinations (kanji)
              </div>
              <textarea
                readOnly
                value={selectedJob?.last_extracted_combinations ?? ""}
                placeholder="Select a job above"
                className="h-40 w-full rounded-xl border border-zinc-200 bg-white p-2 font-mono text-[11px] leading-4 text-zinc-800 dark:border-zinc-800 dark:bg-black dark:text-zinc-100"
              />
            </div>

            <div className="flex flex-col gap-2">
              <div className="text-xs font-medium text-zinc-900 dark:text-zinc-100">
                Cleaned text
              </div>
              <textarea
                readOnly
                value={selectedJob?.last_cleaned_text ?? ""}
                placeholder="Select a job above"
                className="h-56 w-full rounded-xl border border-zinc-200 bg-white p-2 font-mono text-[11px] leading-4 text-zinc-800 dark:border-zinc-800 dark:bg-black dark:text-zinc-100"
              />
            </div>

            <div className="flex flex-col gap-2">
              <div className="text-xs font-medium text-zinc-900 dark:text-zinc-100">
                Raw AI response
              </div>
              <textarea
                readOnly
                value={selectedJob?.last_ai_raw_response ?? ""}
                placeholder="Select a job above"
                className="h-56 w-full rounded-xl border border-zinc-200 bg-white p-2 font-mono text-[11px] leading-4 text-zinc-800 dark:border-zinc-800 dark:bg-black dark:text-zinc-100"
              />
            </div>

            <div className="md:col-span-2 flex flex-col gap-2">
              <div className="text-xs font-medium text-zinc-900 dark:text-zinc-100">
                Parsed AI JSON
              </div>
              <textarea
                readOnly
                value={selectedJob?.last_ai_parsed_json ?? ""}
                placeholder="Select a job above"
                className="h-72 w-full rounded-xl border border-zinc-200 bg-white p-2 font-mono text-[11px] leading-4 text-zinc-800 dark:border-zinc-800 dark:bg-black dark:text-zinc-100"
              />
            </div>
          </div>
        </details>
      </main>
    </div>
  );
}
