import { AiMode, parseAiResponse, ParsedAiResponse } from "./parser.js";

export type AiCallResult = {
  httpStatus: number;
  rawResponseText: string;
  modelContent: string;
  parsed: ParsedAiResponse;
};

const GROQ_OPENAI_BASE_URL = "https://api.groq.com/openai/v1";

function requiredEnv(name: string): string {
  const v = process.env[name];
  if (typeof v !== "string" || !v.trim()) {
    throw new Error(`Missing required env var: ${name}`);
  }
  return v.trim();
}

function joinBaseUrl(base: string, urlPath: string): string {
  const b = base.replace(/\/+$/, "");
  const p = urlPath.replace(/^\/+/, "");
  return `${b}/${p}`;
}

function buildSystemPrompt(): string {
  return [
    "You are a Japanese language parser. Extract structured learning data.",
    "You MUST respond with a single JSON object only.",
    "No markdown. No code fences. No extra commentary.",
  ].join("\n");
}

function buildUserPrompt(args: { mode: AiMode; cleanedText: string }): string {
  const schema =
    args.mode === "kanji"
      ? [
          "{",
          '  "type": "kanji",',
          '  "items": [',
          "    {",
          '      "kanji": "押",',
          '      "onyomi": null,',
          '      "kunyomi": null,',
          '      "meaning_en": "",',
          '      "meaning_uz": "",',
          '      "examples": [',
          "        {",
          '          "sentence": "この書類にはサインと押印が必要だ。",',
          '          "translation_en": "",',
          '          "translation_uz": ""',
          "        }",
          "      ]",
          "    }",
          "  ]",
          "}",
        ].join("\n")
      : [
          "{",
          '  "type": "vocab",',
          '  "items": [',
          "    {",
          '      "word": "押印",',
          '      "reading": "",',
          '      "meaning_en": "",',
          '      "meaning_uz": "",',
          '      "examples": [',
          "        {",
          '          "sentence": "この書類にはサインと押印が必要だ。",',
          '          "translation_en": "",',
          '          "translation_uz": ""',
          "        }",
          "      ]",
          "    }",
          "  ]",
          "}",
        ].join("\n");

  return [
    `mode: ${args.mode}`,
    "",
    "Return STRICT JSON only (no markdown, no commentary).",
    "The JSON MUST follow this schema exactly:",
    schema,
    "",
    "Rules:",
    "- `type` MUST equal the mode above.",
    "- `items` MUST be an array (can be empty).",
    "- Do NOT invent additional fields.",
    '- Use empty strings ("") when information is missing; use null only for onyomi/kunyomi.',
    "- `kanji`/`word` identifiers must be non-empty.",
    "",
    "Text:",
    args.cleanedText,
  ].join("\n");
}

function parseRetryAfterMs(
  rawResponseText: string,
  headerValue: string | null,
): number | null {
  if (headerValue) {
    const seconds = Number(headerValue);
    if (Number.isFinite(seconds) && seconds > 0)
      return Math.round(seconds * 1000);
  }

  // Groq error messages commonly include: "Please try again in 7.385s" or "in 960ms".
  const msg = String(rawResponseText || "");

  // Also seen: "Please try again in 1m43.68s" (minutes + seconds).
  const mAndS = msg.match(/try again in\s*(?:(\d+)m)?\s*([0-9.]+)s/i);
  if (mAndS) {
    const minutes = mAndS[1] ? Number(mAndS[1]) : 0;
    const seconds = Number(mAndS[2]);
    if (
      Number.isFinite(minutes) &&
      minutes >= 0 &&
      Number.isFinite(seconds) &&
      seconds >= 0
    ) {
      const totalSeconds = minutes * 60 + seconds;
      if (totalSeconds > 0) return Math.round(totalSeconds * 1000);
    }
  }

  const sMatch = msg.match(/try again in\s*([0-9.]+)s/i);
  if (sMatch && sMatch[1]) {
    const seconds = Number(sMatch[1]);
    if (Number.isFinite(seconds) && seconds > 0)
      return Math.round(seconds * 1000);
  }
  const msMatch = msg.match(/try again in\s*(\d+)ms/i);
  if (msMatch && msMatch[1]) {
    const ms = Number(msMatch[1]);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }

  return null;
}

export async function callQwenParse(args: {
  cleanedText: string;
  mode: AiMode;
  timeoutMs?: number;
}): Promise<AiCallResult> {
  const apiKey = requiredEnv("GROQ_API_KEY");
  const modelName = requiredEnv("MODEL_NAME");

  const endpoint = joinBaseUrl(GROQ_OPENAI_BASE_URL, "chat/completions");

  const body = {
    model: modelName,
    temperature: 0,
    messages: [
      { role: "system", content: buildSystemPrompt() },
      {
        role: "user",
        content: buildUserPrompt({
          mode: args.mode,
          cleanedText: args.cleanedText,
        }),
      },
    ],
  };

  const input = body.messages[1]?.content ?? "";
  // eslint-disable-next-line no-console
  console.log("AI REQUEST:", input);

  const timeoutMs = Number.isFinite(args.timeoutMs)
    ? Math.max(5_000, args.timeoutMs ?? 60_000)
    : 60_000;

  const maxAttempts = 6;
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    timeout.unref?.();

    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      const httpStatus = res.status;
      const rawResponseText = await res.text();
      const raw = rawResponseText;

      // eslint-disable-next-line no-console
      console.log("AI RESPONSE:", raw);

      if (!res.ok) {
        const err = new Error(
          `AI HTTP ${httpStatus}: ${rawResponseText.slice(0, 500)}`,
        ) as Error & { httpStatus?: number; retryAfterMs?: number };
        err.httpStatus = httpStatus;

        const retryAfterMs = parseRetryAfterMs(
          rawResponseText,
          res.headers.get("retry-after"),
        );
        if (retryAfterMs != null) err.retryAfterMs = retryAfterMs;

        throw err;
      }

      let content = "";
      try {
        const data: unknown = JSON.parse(rawResponseText);
        if (
          typeof data === "object" &&
          data !== null &&
          "choices" in data &&
          Array.isArray((data as { choices?: unknown }).choices)
        ) {
          const choices = (data as { choices: any[] }).choices;
          const first = choices[0];
          const messageContent = first?.message?.content;
          if (typeof messageContent === "string") {
            content = messageContent;
          } else if (typeof first?.text === "string") {
            content = first.text;
          }
        }
      } catch {
        // ignore JSON parse errors; fallback below
      }

      if (!content) {
        // Some providers return raw text.
        content = rawResponseText;
      }

      // Validate JSON output (throws on invalid).
      const parsed = parseAiResponse(content).parsed;
      if (parsed.type !== args.mode) {
        throw new Error(
          `AI JSON type mismatch (expected ${args.mode}, got ${parsed.type})`,
        );
      }

      return {
        httpStatus,
        rawResponseText,
        modelContent: content,
        parsed,
      };
    } catch (e) {
      lastError = e;
      const retryable = isRetryableAiError(e);
      const isLast = attempt >= maxAttempts;
      if (!retryable || isLast) {
        throw e;
      }

      const anyErr = e as Error & { retryAfterMs?: number };
      const retryAfterMs =
        typeof anyErr.retryAfterMs === "number" &&
        Number.isFinite(anyErr.retryAfterMs)
          ? anyErr.retryAfterMs
          : null;

      const baseDelay = retryAfterMs ?? 400 * attempt * attempt;
      // If the provider tells us exactly how long to wait (often on 429), honor it
      // even when it's >30s (e.g., tokens-per-day limits can suggest 1m+ waits).
      // Retry-After can be several minutes (e.g., tokens-per-day). Allow long waits.
      const maxDelayMs = retryAfterMs != null ? 15 * 60_000 : 30_000;
      const delayMs = Math.min(maxDelayMs, Math.max(250, baseDelay + 250));
      await new Promise((r) => setTimeout(r, delayMs));
      continue;
    } finally {
      clearTimeout(timeout);
    }
  }

  // Should never reach here, but keep TypeScript happy.
  throw lastError instanceof Error
    ? lastError
    : new Error("AI request failed after retries");
}

export function isRetryableAiError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = String(err.message || "").toLowerCase();
  const anyErr = err as Error & { httpStatus?: number };
  const status =
    typeof anyErr.httpStatus === "number" ? anyErr.httpStatus : null;

  if (status === 408 || status === 429) return true;
  if (status && status >= 500) return true;

  // Network-ish / transient signals
  if (msg.includes("timeout") || msg.includes("timed out")) return true;
  if (msg.includes("econnreset") || msg.includes("econnrefused")) return true;
  if (msg.includes("rate limit") || msg.includes("quota")) return true;

  // Invalid/partial JSON from the model is usually transient and should be retried.
  if (msg.includes("failed to parse ai json")) return true;
  if (msg.includes("does not contain json")) return true;
  if (msg.includes("empty ai response")) return true;
  if (msg.includes("missing/invalid 'type'")) return true;
  if (msg.includes("missing/invalid 'items'")) return true;
  if (msg.includes("type mismatch")) return true;

  return false;
}
