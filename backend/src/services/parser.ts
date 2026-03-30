export type AiMode = "kanji" | "vocab";

export type KanjiExample = {
  sentence: string;
  translation_en?: string;
  translation_uz?: string;
};

export type KanjiItem = {
  kanji: string;
  onyomi?: string | null;
  kunyomi?: string | null;
  meaning_en: string;
  meaning_uz: string;
  examples?: KanjiExample[];
};

export type KanjiAiResponse = {
  type: "kanji";
  items: KanjiItem[];
};

export type VocabExample = {
  sentence: string;
  translation_en?: string;
  translation_uz?: string;
};

export type VocabItem = {
  word: string;
  reading: string;
  meaning_en: string;
  meaning_uz: string;
  examples?: VocabExample[];
};

export type VocabAiResponse = {
  type: "vocab";
  items: VocabItem[];
};

export type ParsedAiResponse = KanjiAiResponse | VocabAiResponse;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function extractJsonCandidate(text: string): string {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) throw new Error("Empty AI response");

  // Prefer fenced code blocks.
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fence && fence[1]) return fence[1].trim();

  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first >= 0 && last > first) {
    return trimmed.slice(first, last + 1);
  }

  throw new Error("AI response does not contain JSON object");
}

function normalizeType(t: unknown): AiMode | null {
  if (typeof t !== "string") return null;
  const v = t.trim().toLowerCase();
  if (v === "kanji") return "kanji";
  if (v === "vocab" || v === "vocabulary") return "vocab";
  return null;
}

function ensureNonEmptyString(v: unknown, field: string): string {
  if (typeof v !== "string") {
    throw new Error(`AI JSON missing string field: ${field}`);
  }
  const s = v.trim();
  if (!s) throw new Error(`AI JSON empty field: ${field}`);
  return s;
}

function stringOrEmpty(v: unknown): string {
  if (typeof v !== "string") return "";
  return v.trim();
}

function optionalStringOrNull(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s ? s : null;
}

function parseExamples(
  v: unknown,
): { sentence: string; translation_en?: string; translation_uz?: string }[] {
  if (!Array.isArray(v)) return [];
  const out: {
    sentence: string;
    translation_en?: string;
    translation_uz?: string;
  }[] = [];
  for (const e of v) {
    if (!isRecord(e)) continue;
    const sentence = typeof e.sentence === "string" ? e.sentence.trim() : "";
    if (!sentence) continue;
    const translation_en =
      typeof e.translation_en === "string"
        ? e.translation_en.trim()
        : undefined;
    const translation_uz =
      typeof e.translation_uz === "string"
        ? e.translation_uz.trim()
        : undefined;
    out.push({
      sentence,
      translation_en: translation_en || undefined,
      translation_uz: translation_uz || undefined,
    });
  }
  return out;
}

export function parseAiResponse(content: string): {
  raw: string;
  jsonText: string;
  parsed: ParsedAiResponse;
} {
  const jsonText = extractJsonCandidate(content);
  let obj: unknown;
  try {
    obj = JSON.parse(jsonText);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`Failed to parse AI JSON: ${msg}`);
  }

  if (!isRecord(obj)) throw new Error("AI JSON is not an object");

  const itemsVal = obj.items;
  if (!Array.isArray(itemsVal)) {
    throw new Error("AI JSON missing/invalid 'items' array");
  }

  // Some models omit `type` even when instructed. Infer it from item shape.
  let type = normalizeType(obj.type);
  if (!type) {
    const firstItem = itemsVal.find((x) => isRecord(x)) as
      | Record<string, unknown>
      | undefined;
    if (firstItem) {
      if ("kanji" in firstItem) type = "kanji";
      else if ("word" in firstItem) type = "vocab";
    }
  }
  if (!type) throw new Error("AI JSON missing/invalid 'type'");

  if (type === "kanji") {
    const items: KanjiItem[] = [];
    for (const it of itemsVal) {
      if (!isRecord(it)) continue;
      const kanji = ensureNonEmptyString(it.kanji, "items[].kanji");
      const meaning_en = stringOrEmpty(it.meaning_en);
      const meaning_uz = stringOrEmpty(it.meaning_uz);

      items.push({
        kanji,
        onyomi: optionalStringOrNull(it.onyomi),
        kunyomi: optionalStringOrNull(it.kunyomi),
        meaning_en,
        meaning_uz,
        examples: parseExamples(it.examples),
      });
    }

    return {
      raw: content,
      jsonText,
      parsed: {
        type: "kanji",
        items,
      },
    };
  }

  const items: VocabItem[] = [];
  for (const it of itemsVal) {
    if (!isRecord(it)) continue;
    const word = ensureNonEmptyString(it.word, "items[].word");
    const reading = stringOrEmpty(it.reading);
    const meaning_en = stringOrEmpty(it.meaning_en);
    const meaning_uz = stringOrEmpty(it.meaning_uz);

    items.push({
      word,
      reading,
      meaning_en,
      meaning_uz,
      examples: parseExamples(it.examples),
    });
  }

  return {
    raw: content,
    jsonText,
    parsed: {
      type: "vocab",
      items,
    },
  };
}
