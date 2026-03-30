function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const KANJI_RANGE = "\\u4E00-\\u9FFF\\u3400-\\u4DBF";
const KANJI_CLASS = `[${KANJI_RANGE}\\u3005]`;

export function extractCombinations(args: {
  kanji: string;
  sentence: string;
}): string[] {
  const kanji = String(args.kanji ?? "").trim();
  const sentence = String(args.sentence ?? "");
  if (!kanji) return [];
  if (!sentence) return [];

  const k = escapeRegExp(kanji);

  // Spec regex variants:
  // 1) [一-龯]+KANJI[一-龯]*
  // 2) KANJI[一-龯]+
  const re1 = new RegExp(`${KANJI_CLASS}+${k}${KANJI_CLASS}*`, "g");
  const re2 = new RegExp(`${k}${KANJI_CLASS}+`, "g");

  const out = new Set<string>();

  for (const m of sentence.matchAll(re1)) {
    const word = String(m[0] ?? "").trim();
    if (word.length <= 1) continue;
    if (!word.includes(kanji)) continue;
    out.add(word);
  }

  for (const m of sentence.matchAll(re2)) {
    const word = String(m[0] ?? "").trim();
    if (word.length <= 1) continue;
    if (!word.includes(kanji)) continue;
    out.add(word);
  }

  return Array.from(out);
}
