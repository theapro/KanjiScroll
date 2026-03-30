import { withTransaction } from "../db/pool.js";

import { callQwenParse, isRetryableAiError } from "./ai.js";
import { extractCombinations } from "./combination.js";
import { log } from "./logger.js";
import { KanjiAiResponse, VocabAiResponse, VocabItem } from "./parser.js";
import { ClaimedJob, computeBackoffMs } from "./queue.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatExample(ex: {
  sentence: string;
  translation_en?: string;
  translation_uz?: string;
}): string {
  let out = String(ex.sentence ?? "").trim();
  const en =
    typeof ex.translation_en === "string" ? ex.translation_en.trim() : "";
  const uz =
    typeof ex.translation_uz === "string" ? ex.translation_uz.trim() : "";
  if (en) out += `\nEN: ${en}`;
  if (uz) out += `\nUZ: ${uz}`;
  return out.trim();
}

function pickFirstExampleSentence(
  examples:
    | { sentence: string; translation_en?: string; translation_uz?: string }[]
    | undefined,
): string {
  if (!examples || examples.length === 0) return "";
  return formatExample(examples[0]);
}

function buildComboVocabText(
  combos: { word: string; example: string }[],
): string {
  const lines: string[] = [];
  lines.push(
    "You will receive a list of Japanese vocabulary words extracted from Kanji example sentences.",
  );
  lines.push(
    "For EACH provided word, extract reading, meaning_en, meaning_uz, and examples (sentence + optional translations).",
  );
  lines.push(
    "Only include the provided words; do NOT invent additional items.",
  );
  lines.push("Return STRICT JSON only in the Vocabulary format.");
  lines.push("");
  lines.push("Words:");
  for (const c of combos) {
    const ex = c.example ? ` | example: ${c.example.replace(/\n/g, " ")}` : "";
    lines.push(`- ${c.word}${ex}`);
  }
  return lines.join("\n");
}

type ComboCandidate = {
  baseKanji: string;
  word: string;
  example: string;
};

function extractComboCandidates(parsed: KanjiAiResponse): ComboCandidate[] {
  const out: ComboCandidate[] = [];

  for (const item of parsed.items) {
    const examples = item.examples ?? [];
    for (const ex of examples) {
      const sentence = String(ex.sentence ?? "").trim();
      if (!sentence) continue;
      const words = extractCombinations({ kanji: item.kanji, sentence });
      for (const w of words) {
        out.push({
          baseKanji: item.kanji,
          word: w,
          example: formatExample(ex),
        });
      }
    }
  }

  // Dedupe (baseKanji + word) keeping first example.
  const map = new Map<string, ComboCandidate>();
  for (const c of out) {
    const key = `${c.baseKanji}::${c.word}`;
    if (!map.has(key)) map.set(key, c);
  }

  return Array.from(map.values());
}

async function upsertKanjiAndGetId(
  conn: any,
  item: {
    kanji: string;
    onyomi?: string | null;
    kunyomi?: string | null;
    meaning_en: string;
    meaning_uz: string;
  },
): Promise<number> {
  await conn.query(
    "INSERT INTO kanji (kanji, onyomi, kunyomi, meaning_en, meaning_uz) VALUES (:kanji, :onyomi, :kunyomi, :meaning_en, :meaning_uz) ON DUPLICATE KEY UPDATE onyomi=VALUES(onyomi), kunyomi=VALUES(kunyomi), meaning_en=VALUES(meaning_en), meaning_uz=VALUES(meaning_uz)",
    {
      kanji: item.kanji,
      onyomi: item.onyomi ?? null,
      kunyomi: item.kunyomi ?? null,
      meaning_en: item.meaning_en,
      meaning_uz: item.meaning_uz,
    },
  );

  const [rows] = await conn.query("SELECT id FROM kanji WHERE kanji=:kanji", {
    kanji: item.kanji,
  });
  const id = Array.isArray(rows) ? Number((rows as any[])[0]?.id ?? NaN) : NaN;
  if (!Number.isFinite(id))
    throw new Error(`Failed to lookup kanji id for ${item.kanji}`);
  return id;
}

async function insertVocabRows(conn: any, items: VocabItem[]): Promise<void> {
  for (const it of items) {
    const example_sentence = pickFirstExampleSentence(it.examples);
    await conn.query(
      "INSERT INTO vocabulary (word, reading, meaning_en, meaning_uz, example_sentence) VALUES (:word, :reading, :meaning_en, :meaning_uz, :example_sentence)",
      {
        word: it.word,
        reading: it.reading,
        meaning_en: it.meaning_en,
        meaning_uz: it.meaning_uz,
        example_sentence: example_sentence || it.word,
      },
    );
  }
}

function toJsonText(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return '"[unserializable]"';
  }
}

function toPrettyJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return '"[unserializable]"';
  }
}

export async function processClaimedJob(job: ClaimedJob): Promise<void> {
  const started = Date.now();

  await log("info", "job.start", {
    uploadId: job.uploadId,
    jobId: job.jobId,
    data: { attempts: job.attempts },
  });

  let debugRaw: any = { main: null, combo: null };
  let debugParsed: any = { main: null, combo: null };
  let extractedCombosAll: ComboCandidate[] = [];
  let combosToProcess: ComboCandidate[] = [];

  try {
    if (job.mode === "kanji") {
      const main = await callQwenParse({
        cleanedText: job.cleanedText,
        mode: "kanji",
        timeoutMs: 90_000,
      });
      debugRaw.main = main.modelContent;
      debugParsed.main = main.parsed;

      const parsed = main.parsed as KanjiAiResponse;
      extractedCombosAll = extractComboCandidates(parsed);
      combosToProcess = extractedCombosAll.slice(0, 50);

      // eslint-disable-next-line no-console
      console.log(
        "EXTRACTED COMBINATIONS:",
        combosToProcess.map((c) => c.word),
      );

      // Enrich combinations via one vocab-mode call (best-effort, but required for Kanji feed).
      let comboItems: VocabItem[] = [];
      if (combosToProcess.length > 0) {
        const comboText = buildComboVocabText(
          combosToProcess.map((c) => ({ word: c.word, example: c.example })),
        );
        const combo = await callQwenParse({
          cleanedText: comboText,
          mode: "vocab",
          timeoutMs: 90_000,
        });
        debugRaw.combo = combo.modelContent;
        debugParsed.combo = combo.parsed;

        comboItems = (combo.parsed as VocabAiResponse).items;
      }

      const comboMap = new Map<string, VocabItem>();
      for (const it of comboItems) {
        const key = it.word.trim();
        if (key && !comboMap.has(key)) comboMap.set(key, it);
      }

      await withTransaction(async (conn) => {
        // Insert kanji items
        const kanjiIdByChar = new Map<string, number>();
        for (const item of parsed.items) {
          const id = await upsertKanjiAndGetId(conn, item);
          kanjiIdByChar.set(item.kanji, id);
        }

        // Insert combinations
        for (const c of combosToProcess) {
          const kanjiId = kanjiIdByChar.get(c.baseKanji);
          if (!kanjiId) continue;

          const enriched = comboMap.get(c.word);
          const reading = enriched?.reading ?? "";
          const meaning_en = enriched?.meaning_en ?? "";
          const meaning_uz = enriched?.meaning_uz ?? "";
          const example_sentence = enriched?.examples?.length
            ? pickFirstExampleSentence(enriched.examples)
            : c.example;

          await conn.query(
            "INSERT INTO kanji_combinations (kanji_id, word, reading, meaning_en, meaning_uz, example_sentence) VALUES (:kanji_id, :word, :reading, :meaning_en, :meaning_uz, :example_sentence)",
            {
              kanji_id: kanjiId,
              word: c.word,
              reading: reading || "",
              meaning_en: meaning_en || "",
              meaning_uz: meaning_uz || "",
              example_sentence: example_sentence || c.word,
            },
          );
        }

        const durationMs = Date.now() - started;
        await conn.query(
          "UPDATE chunk_jobs SET status='completed', locked_at=NULL, locked_by=NULL, last_error=NULL, last_duration_ms=:dur, last_cleaned_text=:clean, last_ai_raw_response=:raw, last_ai_parsed_json=:parsed, last_extracted_combinations=:combos WHERE id=:id",
          {
            id: job.jobId,
            dur: durationMs,
            clean: job.cleanedText,
            raw: toJsonText(debugRaw),
            parsed: toPrettyJson(debugParsed),
            combos: toPrettyJson({
              totalFound: extractedCombosAll.length,
              processed: combosToProcess,
            }),
          },
        );
      });

      // eslint-disable-next-line no-console
      console.log("DB INSERT SUCCESS");

      await log("info", "job.completed", {
        uploadId: job.uploadId,
        jobId: job.jobId,
        data: {
          combos: combosToProcess.length,
          combosTotal: extractedCombosAll.length,
        },
      });
      return;
    }

    // Vocab mode
    const main = await callQwenParse({
      cleanedText: job.cleanedText,
      mode: "vocab",
      timeoutMs: 90_000,
    });
    debugRaw.main = main.modelContent;
    debugParsed.main = main.parsed;

    const parsed = main.parsed as VocabAiResponse;

    await withTransaction(async (conn) => {
      await insertVocabRows(conn, parsed.items);

      const durationMs = Date.now() - started;
      await conn.query(
        "UPDATE chunk_jobs SET status='completed', locked_at=NULL, locked_by=NULL, last_error=NULL, last_duration_ms=:dur, last_cleaned_text=:clean, last_ai_raw_response=:raw, last_ai_parsed_json=:parsed, last_extracted_combinations=NULL WHERE id=:id",
        {
          id: job.jobId,
          dur: durationMs,
          clean: job.cleanedText,
          raw: toJsonText(debugRaw),
          parsed: toPrettyJson(debugParsed),
        },
      );
    });

    // eslint-disable-next-line no-console
    console.log("DB INSERT SUCCESS");

    await log("info", "job.completed", {
      uploadId: job.uploadId,
      jobId: job.jobId,
      data: { items: parsed.items.length },
    });
  } catch (e) {
    const durationMs = Date.now() - started;
    const errorMessage = e instanceof Error ? e.message : String(e);

    const delayMs = computeBackoffMs(job.attempts);
    const nextRunAt = new Date(Date.now() + delayMs);

    await withTransaction(async (conn) => {
      await conn.query(
        "UPDATE chunk_jobs SET status='failed', locked_at=NULL, locked_by=NULL, last_error=:err, last_duration_ms=:dur, next_run_at=:nextRunAt, last_cleaned_text=:clean, last_ai_raw_response=:raw, last_ai_parsed_json=:parsed, last_extracted_combinations=:combos WHERE id=:id",
        {
          id: job.jobId,
          err: errorMessage,
          dur: durationMs,
          nextRunAt,
          clean: job.cleanedText,
          raw: toJsonText(debugRaw),
          parsed: toPrettyJson(debugParsed),
          combos: extractedCombosAll.length
            ? toPrettyJson({
                totalFound: extractedCombosAll.length,
                processed: combosToProcess,
              })
            : null,
        },
      );
    });

    const retryable = isRetryableAiError(e);
    await log("error", "job.failed", {
      uploadId: job.uploadId,
      jobId: job.jobId,
      data: {
        error: errorMessage,
        retryable,
        attempts: job.attempts,
        nextRunAt: nextRunAt.toISOString(),
      },
    });

    // Small delay to avoid tight-looping on repeated provider failures.
    if (retryable) {
      await sleep(250);
    }
  }
}
