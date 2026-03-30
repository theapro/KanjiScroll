const CIRCLED_NUMBERS =
  /[\u2460-\u2473\u24EA\u24FF\u2776-\u277F\u2780-\u2793]/g;

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

function stripFurigana(text: string): string {
  // Common pattern: 漢字(かんじ) or 漢字（かんじ）
  // Keep the kanji, drop kana reading.
  return text.replace(
    /([\u4E00-\u9FFF\u3400-\u4DBF\u3005]+)[(（]([ぁ-ゖァ-ヶー]+)[)）]/g,
    "$1",
  );
}

export function cleanText(input: string): string {
  let text = String(input ?? "");
  text = normalizeNewlines(text);

  // Remove (numbers) patterns, including full-width parentheses.
  text = text.replace(/\(\s*\d+\s*\)/g, "");
  text = text.replace(/（\s*\d+\s*）/g, "");

  // Remove circled digits like ①②③.
  text = text.replace(CIRCLED_NUMBERS, "");

  // Best-effort furigana removal.
  text = stripFurigana(text);

  // Normalize whitespace per-line (preserve line breaks).
  const lines = text
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l.length > 0);

  const joined = lines.join("\n");
  // Collapse too many blank lines (already removed empties above) and trim.
  return joined.trim();
}
