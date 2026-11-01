// Shared rate limiter for the AWS-backed edge functions (extract-id-text,
// detect-face, check-duplicate-face, compare-faces).
//
// Backed by the consume_ai_rate_limit RPC — see
// supabase/ai-function-rate-limit-migration.sql for why the counters live in
// Postgres rather than in function memory, and what the two scopes mean.
//
// Each function supplies its own defaults, since their costs differ by an
// order of magnitude (check-duplicate-face fans out to one CompareFaces call
// per open registration, up to 50; extract-id-text is a single Textract call).
// Both scopes can be overridden per function via Edge Function secrets without
// a redeploy, and AI_RATE_LIMIT_DISABLED=true turns the whole thing off — a
// deliberate escape hatch, since a global circuit breaker that misfires during
// a live demo would block legitimate visitors from registering.

// Structural, so this file needs no supabase-js import of its own.
type RpcClient = {
  rpc: (
    name: string,
    params: Record<string, unknown>
  ) => PromiseLike<{ data: unknown; error: { message: string } | null }>;
};

export type RateLimitDecision =
  | { allowed: true }
  | { allowed: false; scope: "subject" | "global"; retryAfterSeconds: number };

const ALLOWED: RateLimitDecision = { allowed: true };

function envInt(name: string, fallback: number): number {
  const raw = Deno.env.get(name);
  if (!raw || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

// "extract-id-text" -> "EXTRACT_ID_TEXT", so the secrets read as
// RATE_LIMIT_EXTRACT_ID_TEXT_SUBJECT / _GLOBAL.
function envSlug(functionName: string): string {
  return functionName.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
}

export async function consumeRateLimit(
  admin: RpcClient,
  functionName: string,
  subjectId: string,
  defaults: { subject: number; global: number; windowSeconds?: number }
): Promise<RateLimitDecision> {
  if (Deno.env.get("AI_RATE_LIMIT_DISABLED") === "true") return ALLOWED;

  const slug = envSlug(functionName);
  const windowSeconds = envInt("AI_RATE_LIMIT_WINDOW_SECONDS", defaults.windowSeconds ?? 3600);

  const { data, error } = await admin.rpc("consume_ai_rate_limit", {
    p_function_name: functionName,
    p_subject_id: subjectId,
    p_subject_limit: envInt(`RATE_LIMIT_${slug}_SUBJECT`, defaults.subject),
    p_global_limit: envInt(`RATE_LIMIT_${slug}_GLOBAL`, defaults.global),
    p_window_seconds: windowSeconds
  });

  // Fail OPEN. If the counter table or the RPC is unreachable, a visitor must
  // still be able to register — availability at a physical gate outranks the
  // cost ceiling, and the 5 MB/ownership/session checks in each function are
  // untouched either way. Logged so it shows up in the function logs rather
  // than disappearing silently.
  if (error) {
    console.error(`[rateLimit] ${functionName}: RPC failed, allowing through — ${error.message}`);
    return ALLOWED;
  }

  // returns table(...) comes back as a single-row array.
  const row = (Array.isArray(data) ? data[0] : data) as
    | { allowed?: unknown; scope?: unknown; retry_after_seconds?: unknown }
    | null
    | undefined;

  if (!row || typeof row.allowed !== "boolean") {
    console.error(`[rateLimit] ${functionName}: unexpected RPC shape, allowing through`);
    return ALLOWED;
  }
  if (row.allowed) return ALLOWED;

  const scope = row.scope === "global" ? "global" : "subject";
  const retryAfterSeconds =
    typeof row.retry_after_seconds === "number" && Number.isFinite(row.retry_after_seconds)
      ? Math.max(Math.floor(row.retry_after_seconds), 1)
      : 60;

  console.warn(
    `[rateLimit] ${functionName}: ${scope} limit hit for ${subjectId}, retry in ${retryAfterSeconds}s`
  );
  return { allowed: false, scope, retryAfterSeconds };
}

// Visitor-facing copy: deliberately vague about which scope tripped, so the
// response doesn't tell a prober whether they hit their own ceiling or the
// system-wide one.
export function rateLimitMessage(decision: Extract<RateLimitDecision, { allowed: false }>): string {
  const minutes = Math.ceil(decision.retryAfterSeconds / 60);
  return minutes <= 1
    ? "Too many attempts. Please wait a moment and try again."
    : `Too many attempts. Please try again in about ${minutes} minute${minutes === 1 ? "" : "s"}.`;
}
