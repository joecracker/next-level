// The AI helpers' brain (Tim, 2026-12-17: off Google). When the Worker has an ANTHROPIC_API_KEY,
// every helper asks Claude. Until that key is added, they keep using the old Gemini path so nothing
// breaks in between. Once Claude is set up, a Claude failure is reported, never passed to Google.

export const CLAUDE_MODEL = "claude-sonnet-5-5";
const CLAUDE_TIMEOUT_MS = 45_000;

interface AiEnv {
  ANTHROPIC_API_KEY?: string;
}

/** Gemini's schema words (OBJECT, ARRAY, STRING...) turned into the plain JSON schema Claude reads. */
function toJsonSchema(s: unknown): unknown {
  if (Array.isArray(s)) return s.map(toJsonSchema);
  if (!s || typeof s !== "object") return s;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(s as Record<string, unknown>)) {
    if (k === "type" && typeof v === "string") out.type = v.toLowerCase();
    else if (k === "properties" && v && typeof v === "object")
      out.properties = Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([pk, pv]) => [pk, toJsonSchema(pv)]));
    else if (k === "items") out.items = toJsonSchema(v);
    else if (k === "propertyOrdering" || k === "nullable") continue;
    else out[k] = v;
  }
  return out;
}

/** Asks Claude for an answer in the given shape. Returns it as JSON text, like Gemini's response.text. */
async function askClaude(key: string, prompt: string, schema: unknown, temperature?: number): Promise<{ text: string }> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), CLAUDE_TIMEOUT_MS);
  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      signal: ctl.signal,
      headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: CLAUDE_MODEL,
        max_tokens: 4000,
        ...(typeof temperature === "number" ? { temperature } : {}),
        tools: [{ name: "answer", description: "Give the answer in exactly this shape.", input_schema: toJsonSchema(schema) }],
        // Sonnet 5.5 refuses a forced tool choice, so it is asked plainly and the answer is read
        // from the tool call, or from JSON in its text if it answers that way.
        tool_choice: { type: "auto" },
        system: "Always answer by calling the answer tool exactly once. Do not reply with plain text.",
        messages: [{ role: "user", content: prompt }],
      }),
    });
    if (!res.ok) throw new Error(`Claude said ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const data = (await res.json()) as { content?: Array<{ type: string; input?: unknown; text?: string }> };
    const block = (data.content || []).find((b) => b.type === "tool_use");
    if (block) return { text: JSON.stringify(block.input ?? {}) };
    const text = (data.content || []).filter((b) => b.type === "text").map((b) => b.text || "").join("");
    const json = text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
    if (json) {
      JSON.parse(json); // throws if it is not real JSON
      return { text: json };
    }
    throw new Error("Claude gave no answer");
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw new Error("Claude took too long to answer. Try again.");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

type AiParams = { contents: unknown; config?: { responseSchema?: unknown; temperature?: number } };

/** Claude when the key is set, otherwise the old Gemini call. */
export async function runAi<P extends AiParams>(
  env: AiEnv,
  gemini: (params: P) => Promise<{ text?: string }>,
  params: P,
): Promise<{ text?: string }> {
  if (env.ANTHROPIC_API_KEY) {
    return askClaude(env.ANTHROPIC_API_KEY, String(params.contents), params.config?.responseSchema, params.config?.temperature);
  }
  return gemini(params);
}
