// Reads a receipt photo with AI and returns { title, total, currency, date, category }.
//
// Uses Google Gemini when GEMINI_API_KEY is set (has a free tier), otherwise
// Claude when ANTHROPIC_API_KEY is set. Set one of them as a secret:
//   Supabase dashboard → Edge Functions → Secrets
// Optional: GEMINI_MODEL to pick another Gemini model.
import Anthropic from "npm:@anthropic-ai/sdk@^1.6.0";
import { createClient } from "npm:@supabase/supabase-js@^2.119.0";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const CATEGORIES = ["food", "transport", "stay", "tickets", "shopping", "other"];

const FIELDS = {
  is_receipt: { type: "boolean", description: "false if the image is not a receipt, bill or ticket" },
  title: { type: "string", description: 'Short name of the shop or what was bought, e.g. "Ichiran Ramen"' },
  total: { type: "number", description: "Grand total actually paid, after tax/service charge, as a plain number" },
  currency: { type: "string", description: "ISO 4217 code of the total, e.g. JPY, THB, MYR" },
  date: { type: "string", description: "Date printed on the receipt as YYYY-MM-DD, or empty string if none" },
  category: { type: "string", enum: CATEGORIES },
};
const REQUIRED = Object.keys(FIELDS);

const prompt = (fallbackCurrency: string) =>
  "This is a photo of a receipt, bill or ticket from a trip. Extract the grand total that was " +
  "actually paid, its currency (ISO code - infer it from symbols, language or country when it is " +
  `not printed; if it is still unclear use ${fallbackCurrency}), the date, a short title (shop ` +
  "name or main item, in the receipt's own language is fine), and the best matching category.";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

class ScanError extends Error {
  constructor(message: string, public status = 502) { super(message); }
}

// ---- Google Gemini (free tier available)
async function readWithGemini(key: string, image: string, mediaType: string, fallback: string) {
  const model = Deno.env.get("GEMINI_MODEL") || "gemini-flash-latest";
  const upper = (t: string) => t.toUpperCase();
  const schema = {
    type: "OBJECT",
    properties: Object.fromEntries(Object.entries(FIELDS).map(([k, v]) => [k, { ...v, type: upper(v.type) }])),
    required: REQUIRED,
  };
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({
      contents: [{ parts: [{ inline_data: { mime_type: mediaType, data: image } }, { text: prompt(fallback) }] }],
      generationConfig: { responseMimeType: "application/json", responseSchema: schema, temperature: 0 },
    }),
  });
  if (res.status === 429) throw new ScanError("busy, try again shortly", 429);
  if (!res.ok) {
    console.error("Gemini error", res.status, await res.text());
    throw new ScanError(`AI error ${res.status}`);
  }
  const out = await res.json();
  const text = out?.candidates?.[0]?.content?.parts?.map((p: { text?: string }) => p.text ?? "").join("");
  if (!text) throw new ScanError("could not read this image", 422);
  return JSON.parse(text);
}

// ---- Anthropic Claude (paid)
async function readWithClaude(image: string, mediaType: string, fallback: string) {
  const anthropic = new Anthropic(); // reads ANTHROPIC_API_KEY
  const params = {
    model: "claude-opus-5-5",
    max_tokens: 4096,
    // `fallbacks` lets the API retry on another model if a safety classifier declines.
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: {
      effort: "low",
      format: { type: "json_schema", schema: { type: "object", properties: FIELDS, required: REQUIRED, additionalProperties: false } },
    },
    messages: [{
      role: "user",
      content: [
        { type: "image", source: { type: "base64", media_type: mediaType, data: image } },
        { type: "text", text: prompt(fallback) },
      ],
    }],
  };
  try {
    // deno-lint-ignore no-explicit-any
    const response = await anthropic.beta.messages.create(params as any);
    if (response.stop_reason === "refusal") throw new ScanError("could not read this image", 422);
    const text = response.content.find((b: { type: string }) => b.type === "text") as { text: string } | undefined;
    if (!text) throw new ScanError("no result");
    return JSON.parse(text.text);
  } catch (err) {
    if (err instanceof ScanError) throw err;
    if (err instanceof Anthropic.RateLimitError) throw new ScanError("busy, try again shortly", 429);
    if (err instanceof Anthropic.AuthenticationError) throw new ScanError("server API key is invalid", 500);
    if (err instanceof Anthropic.APIError) throw new ScanError(`AI error ${err.status}`);
    throw err;
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);

  let body: { trip_id?: string; image_base64?: string; media_type?: string; fallback_currency?: string };
  try {
    body = await req.json();
  } catch {
    return json({ error: "invalid json" }, 400);
  }
  const { trip_id, image_base64, fallback_currency = "MYR" } = body;
  const media_type = body.media_type ?? "image/jpeg";
  if (!trip_id || !image_base64) return json({ error: "trip_id and image_base64 are required" }, 400);
  if (!["image/jpeg", "image/png", "image/webp"].includes(media_type)) return json({ error: "unsupported image type" }, 400);
  if (image_base64.length > 7_000_000) return json({ error: "image too large" }, 413);

  // Only members of the trip may use the AI on it.
  const apiKey = Deno.env.get("SUPABASE_ANON_KEY") ?? req.headers.get("apikey") ?? "";
  const supabase = createClient(Deno.env.get("SUPABASE_URL")!, apiKey, {
    global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
  });
  const { data: member, error: memberErr } = await supabase.rpc("is_trip_member", { t: trip_id });
  if (memberErr || member !== true) return json({ error: "not a member of this trip" }, 403);

  const geminiKey = Deno.env.get("GEMINI_API_KEY");
  if (!geminiKey && !Deno.env.get("ANTHROPIC_API_KEY")) {
    return json({ error: "no AI key set: add GEMINI_API_KEY (free) or ANTHROPIC_API_KEY in Edge Function secrets" }, 500);
  }

  try {
    const data = geminiKey
      ? await readWithGemini(geminiKey, image_base64, media_type, fallback_currency)
      : await readWithClaude(image_base64, media_type, fallback_currency);
    if (!data?.is_receipt) return json({ error: "not a receipt" }, 422);
    return json({
      title: String(data.title || "").slice(0, 120),
      total: Number(data.total) || 0,
      currency: String(data.currency || "").toUpperCase(),
      date: /^\d{4}-\d{2}-\d{2}$/.test(data.date) ? data.date : "",
      category: CATEGORIES.includes(data.category) ? data.category : "other",
    });
  } catch (err) {
    if (err instanceof ScanError) return json({ error: err.message }, err.status);
    console.error(err);
    return json({ error: "scan failed" }, 500);
  }
});
