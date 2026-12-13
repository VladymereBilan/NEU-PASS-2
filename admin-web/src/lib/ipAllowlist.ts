// Network (intranet) access control for the Next.js app.
//
// Both audiences live in this one deployment: the admin console under
// app/(protected)/* and the public visitor flow under app/visit/*. They need
// *different* network rules, which is what `IP_ALLOWLIST_SCOPE` selects — see
// docs/INTRANET_SETUP.md for the operational guide.
//
// Pure string/BigInt arithmetic with no dependencies and no Node APIs, because
// this runs inside middleware (Edge runtime).

export type AllowlistScope = "off" | "admin" | "all";

export type AllowedRange = {
  // Network address normalized into the 128-bit space. An IPv4 range is
  // stored in its IPv4-mapped form (::ffff:a.b.c.d) so a v4 CIDR still
  // matches a request that happens to arrive as an IPv4-mapped IPv6 address.
  network: bigint;
  // How many leading bits must match, counted in that same 128-bit space —
  // so an IPv4 /24 is stored as 96 + 24 = 120.
  prefixBits: number;
  // The range exactly as written in the env var, kept for diagnostics.
  source: string;
};

export type AccessDecision =
  | { allowed: true }
  | { allowed: false; reason: "no-client-ip" | "ip-not-allowed" };

// This project's tsconfig targets ES2017, which rejects `0n`-style BigInt
// literals, so every BigInt here is built with the BigInt() constructor
// instead. Named constants keep the arithmetic below readable.
const ZERO = BigInt(0);
const SHIFT_8 = BigInt(8);
const SHIFT_16 = BigInt(16);
const SHIFT_24 = BigInt(24);
const SHIFT_32 = BigInt(32);
const TOTAL_BITS = 128;

// ::ffff:0:0/96 — the block IPv4 addresses occupy when mapped into IPv6.
const V4_MAPPED_PREFIX = BigInt(0xffff) << SHIFT_32;

// Paths that stay reachable from anywhere, in every scope:
//
// - /access-restricted is the block page itself.
// - /privacy must stay publicly reachable because the Google Play listing for
//   the guard app points at it; Play rejects a privacy-policy URL an anonymous
//   crawler cannot fetch. Restricting it would break the app listing rather
//   than improve security — the page holds no data, only policy text.
const ALWAYS_PUBLIC_PREFIXES = ["/access-restricted", "/privacy", "/_next"];

// Additionally public when scope is "admin": the walk-up visitor flow.
// Visitors register from their own phones on mobile data, so an allowlist in
// front of this would reject every legitimate visitor at the gate.
const VISITOR_PREFIXES = ["/visit"];

function matchesPrefix(pathname: string, prefixes: string[]): boolean {
  return prefixes.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

// A request for a file (favicon, background image, logo) rather than a route.
// Keeping these open is what lets the block page render with its own styling
// and branding instead of as unstyled text.
function looksLikeStaticAsset(pathname: string): boolean {
  const lastSegment = pathname.slice(pathname.lastIndexOf("/") + 1);
  return lastSegment.includes(".");
}

export function readAllowlistScope(raw: string | undefined): AllowlistScope {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "admin" || value === "all") return value;
  // Anything unrecognized — including unset — is "off". Deliberate: a typo in
  // this variable must not silently lock everyone out of a live deployment.
  return "off";
}

function parseIpv4Octets(text: string): [number, number, number, number] | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;

  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }

  return octets as [number, number, number, number];
}

function parseIpv4(text: string): bigint | null {
  const octets = parseIpv4Octets(text);
  if (!octets) return null;

  const packed =
    (BigInt(octets[0]) << SHIFT_24) |
    (BigInt(octets[1]) << SHIFT_16) |
    (BigInt(octets[2]) << SHIFT_8) |
    BigInt(octets[3]);

  return V4_MAPPED_PREFIX | packed;
}

function parseIpv6(text: string): bigint | null {
  // Drop any zone id ("fe80::1%eth0") — it identifies an interface, not a host.
  const zoneIndex = text.indexOf("%");
  let value = zoneIndex === -1 ? text : text.slice(0, zoneIndex);
  if (!value) return null;

  // A trailing dotted quad ("::ffff:192.0.2.1") stands for the final two
  // groups — rewrite it to hex so the rest of this function only ever deals
  // with hex groups.
  const lastColon = value.lastIndexOf(":");
  if (lastColon !== -1 && value.slice(lastColon + 1).includes(".")) {
    const octets = parseIpv4Octets(value.slice(lastColon + 1));
    if (!octets) return null;
    const high = ((octets[0] << 8) | octets[1]).toString(16);
    const low = ((octets[2] << 8) | octets[3]).toString(16);
    value = `${value.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const sides = value.split("::");
  if (sides.length > 2) return null;

  const split = (side: string) => (side === "" ? [] : side.split(":"));
  let groups: string[];

  if (sides.length === 2) {
    const head = split(sides[0]);
    const tail = split(sides[1]);
    // "::" always stands for at least one group, so the explicit groups on
    // either side can never add up to all 8.
    if (head.length + tail.length > 7) return null;
    groups = [
      ...head,
      ...new Array<string>(8 - head.length - tail.length).fill("0"),
      ...tail
    ];
  } else {
    groups = split(value);
    if (groups.length !== 8) return null;
  }

  let result = ZERO;
  for (const group of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
    result = (result << SHIFT_16) | BigInt(parseInt(group, 16));
  }

  return result;
}

// Normalizes any IPv4 or IPv6 address into the same 128-bit space, so a single
// comparison path handles both. Returns null for anything unparseable.
export function parseIpAddress(text: string): bigint | null {
  const value = text.trim();
  if (!value) return null;
  return value.includes(":") ? parseIpv6(value) : parseIpv4(value);
}

// Parses ALLOWED_IP_RANGES: a comma (or whitespace) separated list of CIDR
// blocks and/or bare addresses, e.g.
// "203.0.113.0/24, 198.51.100.7, 2001:db8::/32".
// Unparseable entries are skipped rather than throwing — one bad entry pasted
// out of an email must not take down the whole deployment.
export function parseAllowedRanges(raw: string | undefined): AllowedRange[] {
  const ranges: AllowedRange[] = [];

  for (const entry of (raw ?? "").split(/[\s,]+/)) {
    const source = entry.trim();
    if (!source) continue;

    const slashIndex = source.indexOf("/");
    const addressText = slashIndex === -1 ? source : source.slice(0, slashIndex);
    const prefixText = slashIndex === -1 ? "" : source.slice(slashIndex + 1);

    const network = parseIpAddress(addressText);
    if (network === null) continue;

    const isIpv4 = !addressText.includes(":");
    const maxPrefix = isIpv4 ? 32 : TOTAL_BITS;

    let prefix = maxPrefix;
    if (prefixText) {
      if (!/^\d{1,3}$/.test(prefixText)) continue;
      prefix = Number(prefixText);
      if (prefix > maxPrefix) continue;
    }

    ranges.push({
      network,
      // An IPv4 range lives in the mapped ::ffff:0:0/96 block, so its prefix
      // is offset by those 96 fixed bits.
      prefixBits: isIpv4 ? TOTAL_BITS - 32 + prefix : prefix,
      source
    });
  }

  return ranges;
}

export function isIpAllowed(clientIp: string, ranges: AllowedRange[]): boolean {
  const address = parseIpAddress(clientIp);
  if (address === null) return false;

  return ranges.some(({ network, prefixBits }) => {
    const hostBits = BigInt(TOTAL_BITS - prefixBits);
    return address >> hostBits === network >> hostBits;
  });
}

// On Vercel both of these headers are set by the platform. `x-real-ip` is
// preferred because it holds a single value the platform wrote, whereas
// `x-forwarded-for` is a list whose leftmost entry is only trustworthy as long
// as every hop in front of this app overwrites rather than appends to it.
// See docs/INTRANET_SETUP.md — behind any non-Vercel proxy this assumption has
// to be re-checked before the allowlist means anything.
export function getClientIp(headers: { get(name: string): string | null }): string | null {
  const realIp = headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;

  const forwardedFor = headers.get("x-forwarded-for");
  if (!forwardedFor) return null;

  const first = forwardedFor.split(",")[0]?.trim();
  return first || null;
}

export function evaluateRequestAccess(input: {
  pathname: string;
  clientIp: string | null;
  scope: AllowlistScope;
  ranges: AllowedRange[];
}): AccessDecision {
  const { pathname, clientIp, scope, ranges } = input;

  if (scope === "off") return { allowed: true };

  // No configured ranges means nothing *could* be allowed, which would lock
  // out every user including the admins who need to fix it. Treat an empty or
  // entirely-unparseable list as "not configured yet" and allow — flipping the
  // scope switch alone is never enough to enable the restriction, the ranges
  // have to be there too. This is the deliberate fail-open documented in
  // docs/INTRANET_SETUP.md.
  if (ranges.length === 0) return { allowed: true };

  if (matchesPrefix(pathname, ALWAYS_PUBLIC_PREFIXES)) return { allowed: true };
  if (looksLikeStaticAsset(pathname)) return { allowed: true };
  if (scope === "admin" && matchesPrefix(pathname, VISITOR_PREFIXES)) {
    return { allowed: true };
  }

  // Fail closed on an unknown client IP. "Intranet only" cannot be enforced
  // against a request whose origin we are unable to determine, and on Vercel
  // the platform always sets these headers — so in practice this only happens
  // when running locally, where the scope should be "off" anyway.
  if (!clientIp) return { allowed: false, reason: "no-client-ip" };

  return isIpAllowed(clientIp, ranges)
    ? { allowed: true }
    : { allowed: false, reason: "ip-not-allowed" };
}
