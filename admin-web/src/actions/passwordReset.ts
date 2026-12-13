"use server";

import { createAdminClient } from "@/lib/supabase/admin";
import { adminUsernameToEmail } from "@/lib/syntheticAuth";
import { escapeLikePattern } from "@/lib/likeEscape";

// Callable while signed out — unlike accounts.ts, these actions have no
// requireAdmin() gate. Every path below must return the same generic result
// regardless of whether the username exists or has a recovery email on
// file, so a caller can never use this to enumerate admin accounts.

// Per-process, best-effort cooldown so repeated clicks don't re-trigger a
// generateLink + email send. Resets on server restart and isn't shared
// across instances — acceptable for this prototype's single-process
// deployment, not a substitute for real rate limiting. Capped and swept so
// an attacker spamming distinct usernames can't grow this unboundedly.
const RESET_COOLDOWN_MS = 60_000;
const MAX_TRACKED_KEYS = 500;
const lastRequestedAt = new Map<string, number>();

function shouldSkipForCooldown(key: string, now: number) {
  for (const [trackedKey, requestedAt] of lastRequestedAt) {
    if (now - requestedAt >= RESET_COOLDOWN_MS) {
      lastRequestedAt.delete(trackedKey);
    }
  }

  const last = lastRequestedAt.get(key);
  if (last && now - last < RESET_COOLDOWN_MS) {
    return true;
  }

  // Map only ever holds keys requested within the last RESET_COOLDOWN_MS
  // (older ones are swept above), and an existing key is never re-set
  // without first being deleted — so iteration order is oldest-first.
  // If full, evict the oldest tracked key rather than skip tracking this
  // one, so a brand-new username is never left with no cooldown at all.
  if (lastRequestedAt.size >= MAX_TRACKED_KEYS) {
    const oldestKey = lastRequestedAt.keys().next().value;
    if (oldestKey !== undefined) {
      lastRequestedAt.delete(oldestKey);
    }
  }
  lastRequestedAt.set(key, now);
  return false;
}

// Response time must be equalized across every branch (empty input,
// cooldown, unknown username, no recovery email, or a full generate+send) so
// a caller can't infer which branch ran — and therefore whether an account
// exists — by timing the response. That requires both a floor (pad fast
// branches up to this) AND a ceiling (cap the slow generateLink+Resend
// branch so it can't run past this) — a floor alone still lets the slow
// branch's real latency bleed through whenever it exceeds the floor.
const TARGET_DURATION_MS = 2000;

export async function requestAdminPasswordReset(username: string) {
  const trimmed = username.trim();
  const startedAt = Date.now();

  if (trimmed && !shouldSkipForCooldown(adminUsernameToEmail(trimmed), startedAt)) {
    try {
      await withTimeout(performReset(trimmed), TARGET_DURATION_MS);
    } catch {
      // Swallow — timeout, network failure, or "no account" must all look
      // identical to the caller. On a timeout, generateLink/send may still
      // complete in the background after we've already moved on below.
    }
  }

  const elapsed = Date.now() - startedAt;
  if (elapsed < TARGET_DURATION_MS) {
    await new Promise((resolve) => setTimeout(resolve, TARGET_DURATION_MS - elapsed));
  }

  return { ok: true } as const;
}

async function performReset(trimmed: string) {
  const admin = createAdminClient();
  // Both console roles, so promoting the break-glass account to 'superadmin'
  // does not silently remove it from its own recovery path.
  const { data: profile } = await admin
    .from("profiles")
    .select("recovery_email")
    .in("account_type", ["admin", "superadmin"])
    .ilike("username", escapeLikePattern(trimmed))
    .maybeSingle();

  if (!profile?.recovery_email) return;

  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";
  const { data: linkData, error: linkError } = await admin.auth.admin.generateLink({
    type: "recovery",
    email: adminUsernameToEmail(trimmed),
    options: { redirectTo: `${siteUrl}/reset-password` }
  });

  if (!linkError && linkData?.properties?.action_link) {
    await sendPasswordResetEmail(profile.recovery_email, linkData.properties.action_link);
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function sendPasswordResetEmail(to: string, actionLink: string) {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.RESEND_FROM_EMAIL;
  if (!apiKey || !from) return;

  await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      from,
      to,
      subject: "Reset your NEU Pass admin password",
      html: `<p>A password reset was requested for your NEU Pass admin account.</p><p><a href="${actionLink}">Reset your password</a></p><p>If you didn't request this, you can safely ignore this email.</p>`
    })
  });
}
