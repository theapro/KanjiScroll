"use client";

import { useEffect, useMemo, useRef, useState } from "react";

type Mode = "kanji" | "vocab";

type FeedItem = {
  id: number;
  word: string;
  reading: string;
  meaning_en: string;
  meaning_uz: string;
  example_sentence: string;
  base_kanji?: string;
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

function readNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function readString(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  return String(value);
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

function coerceFeedItem(value: unknown): FeedItem | null {
  const record = asRecord(value);
  if (!record) return null;

  const id = readNumber(record["id"]);
  const word = readString(record["word"]).trim();
  if (id === null || !word) return null;

  const reading = readString(record["reading"]).trim();
  const meaning_en = readString(record["meaning_en"]).trim();
  const meaning_uz = readString(record["meaning_uz"]).trim();
  const example_sentence = readString(record["example_sentence"]).trim();
  const base_kanji = readString(record["base_kanji"]).trim();

  return {
    id,
    word,
    reading,
    meaning_en,
    meaning_uz,
    example_sentence,
    base_kanji: base_kanji ? base_kanji : undefined,
  };
}

function parseMode(value: string | null): Mode {
  const v = String(value || "")
    .trim()
    .toLowerCase();
  if (v === "vocab" || v === "vocabulary") return "vocab";
  return "kanji";
}

function normalizeExample(text: string): string[] {
  const t = String(text ?? "");
  const lines = t
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.length ? lines : [t.trim()].filter(Boolean);
}

export default function FeedPage({
  searchParams,
}: {
  searchParams: Record<string, string | string[] | undefined>;
}) {
  const apiBaseUrl = useMemo(() => {
    return process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://127.0.0.1:8000";
  }, []);

  const mode = useMemo(() => {
    const raw =
      typeof searchParams.mode === "string" ? searchParams.mode : null;
    return parseMode(raw);
  }, [searchParams.mode]);

  const [items, setItems] = useState<FeedItem[]>([]);
  const [after, setAfter] = useState<number>(0);
  const [nextAfter, setNextAfter] = useState<number | null>(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [flipped, setFlipped] = useState<Record<number, boolean>>({});

  const scrollerRef = useRef<HTMLDivElement | null>(null);

  async function fetchMore(reset: boolean): Promise<void> {
    if (loading) return;
    if (!reset && nextAfter === null) return;

    setLoading(true);
    setError(null);

    try {
      const url = new URL(
        mode === "kanji" ? "/kanji/feed" : "/vocab/feed",
        apiBaseUrl,
      );
      url.searchParams.set("limit", "50");
      url.searchParams.set("after", String(reset ? 0 : after));

      const res = await fetch(url.toString());
      const text = await res.text();
      const json = safeJsonParse(text);

      if (!res.ok) {
        const msg = getErrorDetail(json) ?? `HTTP ${res.status}`;
        throw new Error(msg);
      }

      const record = asRecord(json);
      const rawItems =
        record && Array.isArray(record["items"]) ? record["items"] : [];
      const newItems = rawItems
        .map(coerceFeedItem)
        .filter((x): x is FeedItem => x !== null);

      const nextAfterRaw = record ? record["nextAfter"] : undefined;
      let na: number | null;
      if (nextAfterRaw === null) {
        na = null;
      } else {
        na = readNumber(nextAfterRaw);
        if (na === null)
          na = newItems.length ? newItems[newItems.length - 1].id : null;
      }

      if (reset) {
        setItems(newItems);
        setAfter(na ?? 0);
      } else {
        setItems((prev) => [...prev, ...newItems]);
        setAfter(na ?? after);
      }

      setNextAfter(na);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    // Reset feed when mode changes.
    setItems([]);
    setAfter(0);
    setNextAfter(0);
    setFlipped({});
    void fetchMore(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;

    const onScroll = () => {
      const nearBottom =
        el.scrollTop + el.clientHeight >= el.scrollHeight - 200;
      if (nearBottom) {
        void fetchMore(false);
      }
    };

    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [after, nextAfter, loading, mode]);

  return (
    <div className="relative h-screen bg-black">
      {error ? (
        <div className="absolute left-0 right-0 top-0 z-10 border-b border-red-900/50 bg-red-950/30 px-4 py-2 text-sm text-red-200">
          Error: {error}
        </div>
      ) : null}

      <div
        ref={scrollerRef}
        className={
          "h-screen overflow-y-scroll snap-y snap-mandatory" +
          (error ? " pt-12" : "")
        }
      >
        {items.map((it) => {
          const id = it.id;
          const isFlipped = Boolean(flipped[id]);

          const frontText = it.word;

          const reading = it.reading;
          const meaning_en = it.meaning_en;
          const meaning_uz = it.meaning_uz;
          const exampleLines = normalizeExample(it.example_sentence);

          return (
            <section
              key={id}
              className="relative flex h-screen w-full snap-start items-center justify-center"
              onClick={() =>
                setFlipped((prev) => ({ ...prev, [id]: !Boolean(prev[id]) }))
              }
            >
              <div className="mx-auto flex w-full max-w-xl flex-col gap-4 rounded-2xl border border-zinc-800 bg-zinc-950/40 p-8 text-zinc-100">
                {!isFlipped ? (
                  <>
                    <div className="text-xs text-zinc-400">Tap to flip</div>
                    <div className="text-center text-6xl font-semibold tracking-tight">
                      {frontText}
                    </div>
                    {mode === "kanji" && it.base_kanji ? (
                      <div className="text-center text-sm text-zinc-400">
                        base kanji: {it.base_kanji}
                      </div>
                    ) : null}
                  </>
                ) : (
                  <>
                    <div className="text-xs text-zinc-400">Tap to flip</div>
                    <div className="text-2xl font-semibold">{frontText}</div>
                    <div className="text-sm text-zinc-300">
                      <div>
                        <span className="text-zinc-400">reading:</span>{" "}
                        {reading || "-"}
                      </div>
                      <div className="mt-2">
                        <div className="text-zinc-400">meaning (EN)</div>
                        <div className="whitespace-pre-wrap">
                          {meaning_en || "-"}
                        </div>
                      </div>
                      <div className="mt-2">
                        <div className="text-zinc-400">meaning (UZ)</div>
                        <div className="whitespace-pre-wrap">
                          {meaning_uz || "-"}
                        </div>
                      </div>
                      <div className="mt-3">
                        <div className="text-zinc-400">example</div>
                        <div className="whitespace-pre-wrap">
                          {exampleLines.join("\n") || "-"}
                        </div>
                      </div>
                    </div>
                  </>
                )}
              </div>
            </section>
          );
        })}

        {loading ? (
          <div className="flex h-40 items-center justify-center text-sm text-zinc-400">
            Loading…
          </div>
        ) : null}

        {!loading && items.length === 0 ? (
          <div className="flex h-40 items-center justify-center text-sm text-zinc-400">
            No items yet.
          </div>
        ) : null}

        {!loading && nextAfter === null && items.length > 0 ? (
          <div className="flex h-40 items-center justify-center text-sm text-zinc-400">
            End of feed.
          </div>
        ) : null}
      </div>
    </div>
  );
}
