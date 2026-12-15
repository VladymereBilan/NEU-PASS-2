import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import {
  evaluateRequestAccess,
  getClientIp,
  parseAllowedRanges,
  readAllowlistScope
} from "@/lib/ipAllowlist";

// Header the block page reads to show the viewer which IP was seen, so NEU IT
// can be told the exact address to allowlist. Overwritten on every path —
// allowed and blocked alike — so a client-supplied value of the same name can
// never reach the page. /access-restricted is always publicly reachable, so
// without this a direct request could forge the IP the page displays.
const CLIENT_IP_HEADER = "x-neu-pass-client-ip";

// Parsed once per isolate rather than per request — the env vars can't change
// without a redeploy, and CIDR parsing on every request would be pure waste.
const ALLOWLIST_SCOPE = readAllowlistScope(process.env.IP_ALLOWLIST_SCOPE);
const ALLOWED_RANGES = parseAllowedRanges(process.env.ALLOWED_IP_RANGES);

export async function middleware(request: NextRequest) {
  // Network check first: it needs no I/O, and a request that isn't allowed in
  // shouldn't have a Supabase session refreshed for it.
  const clientIp = getClientIp(request.headers);

  // Rebuilt per use rather than snapshotted once: the Supabase block below
  // writes refreshed auth cookies onto `request`, and those live in the same
  // header bag, so a stale copy would drop them.
  const sanitizedHeaders = () => {
    const headers = new Headers(request.headers);
    headers.set(CLIENT_IP_HEADER, clientIp ?? "");
    return headers;
  };
  const access = evaluateRequestAccess({
    pathname: request.nextUrl.pathname,
    clientIp,
    scope: ALLOWLIST_SCOPE,
    ranges: ALLOWED_RANGES
  });

  if (!access.allowed) {
    // Rewrite rather than redirect so the address bar keeps the URL the user
    // actually asked for, and the 403 is honest about what happened. A rewrite
    // does not re-enter middleware, so this cannot loop.
    return NextResponse.rewrite(new URL("/access-restricted", request.url), {
      status: 403,
      request: { headers: sanitizedHeaders() }
    });
  }

  // Refreshes the Supabase auth session cookie so Server Components always see
  // an up-to-date session (a Server Component alone can't write cookies, so
  // without this the session would silently expire).
  let response = NextResponse.next({ request: { headers: sanitizedHeaders() } });

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
          response = NextResponse.next({ request: { headers: sanitizedHeaders() } });
          cookiesToSet.forEach(({ name, value, options }) =>
            response.cookies.set(name, value, options)
          );
        }
      }
    }
  );

  await supabase.auth.getUser();

  return response;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"]
};
