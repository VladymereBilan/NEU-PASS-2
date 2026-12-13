// Supabase Edge Function — deploy with `supabase functions deploy check-red-list-face`.
// AWS credentials are read only from Edge Function secrets (the same ones
// already configured for compare-faces/extract-id-text/detect-face/
// check-duplicate-face) and are never sent to the client.
//
// Scope: called from submitVisitorRegistration (admin-web) just before a new
// registration is inserted. Compares the new face photo against the stored
// face photo of every ACTIVE red-list entry, and reports the best match.
//
// Closely mirrors check-duplicate-face, which does the same fan-out against
// open registrations. Kept as a separate function rather than a parameter on
// that one because the two differ in what they return (an entry id, so the
// guard can be shown which listing matched), in their candidate set, and in
// consequence: a duplicate-face hit rejects the registration outright, while
// a red-list face hit only flags it for a guard. Conflating them would make
// it easy to accidentally give a Rekognition false positive the power to deny
// entry.
import {
  CompareFacesCommand,
  RekognitionClient
} from "npm:@aws-sdk/client-rekognition@3";
import { createClient } from "npm:@supabase/supabase-js@2";
import { consumeRateLimit, rateLimitMessage } from "../_shared/rateLimit.ts";

type RedListFaceResult = {
  success: boolean;
  matched: boolean;
  similarity: number | null;
  entryId: string | null;
  reason?: string;
};

// Bounds worst-case concurrent Storage downloads + Rekognition calls, the
// same way check-duplicate-face does. A red list for a single university gate
// is expected to hold tens of entries, not thousands.
const MAX_CANDIDATES = 50;

const headers = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type"
};

function response(body: RedListFaceResult, status = 200) {
  return new Response(JSON.stringify(body), { status, headers });
}

function errorResult(reason: string): RedListFaceResult {
  return { success: false, matched: false, similarity: null, entryId: null, reason };
}

function configuredThreshold(): number {
  const raw = Deno.env.get("FACE_MATCH_THRESHOLD");
  if (!raw || raw.trim() === "") return 80;
  const configured = Number(raw);
  return Number.isFinite(configured) ? configured : 80;
}

function bestSimilarity(matches: Array<{ Similarity?: number }> | undefined): number | null {
  const values = (matches ?? [])
    .map((match) => match.Similarity)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  return values.length > 0 ? Math.max(...values) : null;
}

function authorizationToken(request: Request): string | null {
  const value = request.headers.get("Authorization");
  return value?.startsWith("Bearer ") ? value.slice("Bearer ".length) : null;
}

function supabaseClients(request: Request) {
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const token = authorizationToken(request);

  if (!supabaseUrl || !anonKey || !serviceRoleKey || !token) return null;

  const caller = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: `Bearer ${token}` } }
  });
  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false }
  });
  return { caller, admin };
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers });
  if (request.method !== "POST") {
    return response(errorResult("Method not allowed."), 405);
  }

  const region = Deno.env.get("AWS_REGION");
  const accessKeyId = Deno.env.get("AWS_ACCESS_KEY_ID");
  const secretAccessKey = Deno.env.get("AWS_SECRET_ACCESS_KEY");

  if (!region || !accessKeyId || !secretAccessKey) {
    return response(errorResult("AWS Rekognition is not configured."));
  }

  const clients = supabaseClients(request);
  if (!clients) {
    return response(errorResult("Request authentication is not configured."), 401);
  }

  const { data: userData, error: userError } = await clients.caller.auth.getUser();
  if (userError || !userData.user) {
    return response(errorResult("An active session is required."), 401);
  }

  let body: { faceImagePath?: unknown };
  try {
    body = await request.json();
  } catch {
    return response(errorResult("Invalid request body."), 400);
  }

  const faceImagePath = typeof body.faceImagePath === "string" ? body.faceImagePath : "";
  if (!faceImagePath) {
    return response(errorResult("faceImagePath is required."), 400);
  }

  // Same ownership scoping as detect-face/check-duplicate-face: a visitor may
  // only run this against their own just-uploaded face photo. Without it this
  // function would be an oracle for "is the person in this photo red-listed?"
  // against any stored face image.
  if (!faceImagePath.startsWith(`${userData.user.id}/`)) {
    return response(errorResult("You may only check your own face photo."), 403);
  }

  // Same budget as check-duplicate-face: one invocation fans out to one
  // CompareFaces call per active red-list entry, and it runs once per
  // registration submit rather than per photo retake.
  const limit = await consumeRateLimit(clients.admin, "check-red-list-face", userData.user.id, {
    subject: 8,
    global: 250
  });
  if (!limit.allowed) {
    return new Response(JSON.stringify(errorResult(rateLimitMessage(limit))), {
      status: 429,
      headers: { ...headers, "Retry-After": String(limit.retryAfterSeconds) }
    });
  }

  // Candidate list first: with an empty red list there is nothing to download
  // and nothing to pay AWS for.
  const { data: entries, error: queryError } = await clients.admin
    .from("visitor_red_list")
    .select("id, face_image_path")
    .is("removed_at", null)
    .not("face_image_path", "is", null)
    // Newest first, so if the cap is ever hit it is the oldest listings that
    // fall off rather than an arbitrary subset.
    .order("created_at", { ascending: false })
    .limit(MAX_CANDIDATES);

  if (queryError) {
    return response(errorResult(`Unable to look up the red list: ${queryError.message}`));
  }
  if (!entries || entries.length === 0) {
    return response({ success: true, matched: false, similarity: null, entryId: null });
  }

  const { data: newPhoto, error: newPhotoError } = await clients.admin.storage
    .from("visitor-faces")
    .download(faceImagePath);
  if (newPhotoError || !newPhoto) {
    return response(errorResult("The stored face image could not be retrieved."));
  }

  const threshold = configuredThreshold();
  const maxBytes = 5 * 1024 * 1024;

  try {
    const newBytes = new Uint8Array(await newPhoto.arrayBuffer());
    if (newBytes.length > maxBytes) {
      return response(errorResult("Face image exceeds the 5 MB limit."), 400);
    }

    const client = new RekognitionClient({
      region,
      credentials: { accessKeyId, secretAccessKey }
    });

    // Concurrent, for the same reason as check-duplicate-face: sequential
    // downloads plus CompareFaces calls would leave the visitor's submit
    // button hanging. One candidate failing (purged photo, no detectable
    // face in it) resolves to 0 rather than aborting the rest.
    const scored = await Promise.all(
      (entries as { id: string; face_image_path: string }[]).map(
        async (entry): Promise<{ id: string; similarity: number }> => {
          const { data: candidatePhoto, error: candidateError } = await clients.admin.storage
            .from("visitor-faces")
            .download(entry.face_image_path);
          if (candidateError || !candidatePhoto) return { id: entry.id, similarity: 0 };

          const candidateBytes = new Uint8Array(await candidatePhoto.arrayBuffer());
          if (candidateBytes.length > maxBytes) return { id: entry.id, similarity: 0 };

          try {
            const result = await client.send(
              new CompareFacesCommand({
                SourceImage: { Bytes: newBytes },
                TargetImage: { Bytes: candidateBytes },
                SimilarityThreshold: 0
              })
            );
            return { id: entry.id, similarity: bestSimilarity(result.FaceMatches) ?? 0 };
          } catch {
            return { id: entry.id, similarity: 0 };
          }
        }
      )
    );

    // Report the single strongest match, with its entry id, so the guard is
    // shown the specific listing to read rather than "something matched".
    const best = scored.reduce(
      (winner, candidate) => (candidate.similarity > winner.similarity ? candidate : winner),
      { id: "", similarity: 0 }
    );

    const matched = best.similarity >= threshold;

    return response({
      success: true,
      matched,
      similarity: matched ? best.similarity : null,
      entryId: matched ? best.id : null
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : "UnknownError";
    return response(errorResult(`AWS Rekognition red list check failed: ${name}.`));
  }
});
