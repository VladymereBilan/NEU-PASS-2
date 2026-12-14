// Supabase Edge Function — deploy with `supabase functions deploy compare-faces`.
// AWS credentials are read only from Edge Function secrets and are never sent
// to any client.
//
// Scope: the registration-time identity check — does the selfie the visitor
// just took match the face printed on the ID document they just photographed?
// Called from submitVisitorRegistration (admin-web) with the two Storage
// paths, right before the registration row is inserted.
//
// A high-similarity result stores face_verification_status = 'Matched' on the
// registration; anything else (low similarity, no detectable face on the ID,
// an AWS error, a rate limit) stores 'Ready for Guard Review' together with
// whatever score exists. It never rejects a registration — the guard still
// compares both photos on the Pending card before approving, so a false
// negative here costs a human look, not an entry.
//
// This function used to serve the guard's checkout-time comparison (a live
// photo against the stored selfie). That step no longer exists: facial
// verification happens once, here, and checkout is a QR scan plus the guard's
// own look at the registered selfie. Nothing calls the old mode any more, so
// its body is gone rather than left unreachable. Note the consequence for
// deployment — an older guard APK still posting {visitorId, targetImageBase64}
// gets a 400 from this version, so the redeploy and the new APK ship together.
import {
  CompareFacesCommand,
  RekognitionClient
} from "npm:@aws-sdk/client-rekognition@3";
import { createClient } from "npm:@supabase/supabase-js@2";
import { consumeRateLimit, rateLimitMessage } from "../_shared/rateLimit.ts";

type ComparisonResult = {
  success: boolean;
  provider: "aws_rekognition";
  similarity: number | null;
  threshold: number | null;
  matched: boolean;
  result: "MATCHED" | "UNMATCHED" | "ERROR";
  reason?: string;
};

const headers = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type"
};

function response(body: ComparisonResult, status = 200) {
  return new Response(JSON.stringify(body), { status, headers });
}

function errorResult(reason: string, threshold: number | null): ComparisonResult {
  return {
    success: false,
    provider: "aws_rekognition",
    similarity: null,
    threshold,
    matched: false,
    result: "ERROR",
    reason
  };
}

// Deliberately its own secret rather than the FACE_MATCH_THRESHOLD shared with
// check-duplicate-face: these two thresholds answer different questions and
// must be movable independently. 90 is the default because a selfie compared
// against a small, often years-old portrait photographed through a laminate
// scores lower than a live-to-live comparison, while this result only decides
// whether a guard is told "matched" or "compare these yourself".
function configuredThreshold(): number {
  const raw = Deno.env.get("ID_FACE_MATCH_THRESHOLD");
  if (!raw || raw.trim() === "") return 90;
  const configured = Number(raw);
  return Number.isFinite(configured) ? configured : 90;
}

function bestSimilarity(
  matches: Array<{ Similarity?: number }> | undefined
): number | null {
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
    return response(errorResult("Method not allowed.", null), 405);
  }

  const threshold = configuredThreshold();
  const region = Deno.env.get("AWS_REGION");
  const accessKeyId = Deno.env.get("AWS_ACCESS_KEY_ID");
  const secretAccessKey = Deno.env.get("AWS_SECRET_ACCESS_KEY");

  if (!region || !accessKeyId || !secretAccessKey) {
    return response(errorResult("AWS Rekognition is not configured.", threshold));
  }

  const clients = supabaseClients(request);
  if (!clients) {
    return response(errorResult("Request authentication is not configured.", threshold), 401);
  }

  const { data: userData, error: userError } = await clients.caller.auth.getUser();
  if (userError || !userData.user) {
    return response(errorResult("An active session is required.", threshold), 401);
  }

  let body: { idImagePath?: unknown; faceImagePath?: unknown };
  try {
    body = await request.json();
  } catch {
    return response(errorResult("Invalid request body.", threshold), 400);
  }

  const idImagePath = typeof body.idImagePath === "string" ? body.idImagePath : "";
  const faceImagePath = typeof body.faceImagePath === "string" ? body.faceImagePath : "";
  if (!idImagePath || !faceImagePath) {
    return response(errorResult("idImagePath and faceImagePath are required.", threshold), 400);
  }

  // Same ownership scoping as detect-face/check-duplicate-face: both buckets
  // use the "{auth.uid()}/{filename}" path convention (see
  // admin-web/src/lib/visitorImageUpload.ts), so this also stops one visitor
  // from comparing another visitor's photos through this function.
  const ownPrefix = `${userData.user.id}/`;
  if (!idImagePath.startsWith(ownPrefix) || !faceImagePath.startsWith(ownPrefix)) {
    return response(errorResult("You may only compare your own photos.", threshold), 403);
  }

  // One CompareFaces call per invocation, and one invocation per registration
  // submit (not per retake — the comparison runs server-side at submit). The
  // subject ceiling leaves room for repeated submits after a validation
  // failure; the global ceiling is the part that actually caps AWS spend.
  const limit = await consumeRateLimit(clients.admin, "compare-faces", userData.user.id, {
    subject: 10,
    global: 500
  });
  if (!limit.allowed) {
    return new Response(
      JSON.stringify(errorResult(rateLimitMessage(limit), threshold)),
      {
        status: 429,
        headers: { ...headers, "Retry-After": String(limit.retryAfterSeconds) }
      }
    );
  }

  const maxBytes = 5 * 1024 * 1024;

  const [selfieDownload, idDownload] = await Promise.all([
    clients.admin.storage.from("visitor-faces").download(faceImagePath),
    clients.admin.storage.from("visitor-ids").download(idImagePath)
  ]);

  if (selfieDownload.error || !selfieDownload.data) {
    return response(errorResult("The stored face photo could not be retrieved.", threshold));
  }
  if (idDownload.error || !idDownload.data) {
    return response(errorResult("The stored ID photo could not be retrieved.", threshold));
  }

  try {
    const selfieBytes = new Uint8Array(await selfieDownload.data.arrayBuffer());
    const idBytes = new Uint8Array(await idDownload.data.arrayBuffer());
    if (selfieBytes.length > maxBytes || idBytes.length > maxBytes) {
      return response(errorResult("A photo exceeds the 5 MB limit.", threshold), 400);
    }

    const client = new RekognitionClient({
      region,
      credentials: { accessKeyId, secretAccessKey }
    });
    // The selfie is the SOURCE and the ID photo is the TARGET, not the other
    // way round: Rekognition requires the source image to hold exactly one
    // face (it uses the largest) while the target may hold several, and an ID
    // card commonly carries a second, smaller ghost portrait beside the main
    // one. SimilarityThreshold 0 so the real score always comes back, and the
    // decision against `threshold` is made here rather than by AWS filtering.
    const result = await client.send(
      new CompareFacesCommand({
        SourceImage: { Bytes: selfieBytes },
        TargetImage: { Bytes: idBytes },
        SimilarityThreshold: 0
      })
    );

    const similarity = bestSimilarity(result.FaceMatches);
    if (similarity !== null) {
      const matched = similarity >= threshold;
      return response({
        success: true,
        provider: "aws_rekognition",
        similarity,
        threshold,
        matched,
        result: matched ? "MATCHED" : "UNMATCHED"
      });
    }

    if (result.UnmatchedFaces && result.UnmatchedFaces.length > 0) {
      return response({
        success: true,
        provider: "aws_rekognition",
        similarity: null,
        threshold,
        matched: false,
        result: "UNMATCHED",
        reason: "A face was found on the ID, but Rekognition returned no similarity score."
      });
    }

    return response(
      errorResult("No detectable face was found on the ID photo.", threshold)
    );
  } catch (error) {
    const name = error instanceof Error ? error.name : "UnknownError";
    return response(errorResult(`AWS Rekognition comparison failed: ${name}.`, threshold));
  }
});
