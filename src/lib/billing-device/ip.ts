import net from "net";
import { headers } from "next/headers";

export type IpFamily = "IPv4" | "IPv6";

export interface NormalizedClientIp {
  ip: string;
  family: IpFamily;
}

/**
 * Normalizes an IPv4 or IPv6 address into a canonical string for exact comparison.
 * - Unwraps IPv4-mapped IPv6 addresses (e.g. "::ffff:203.0.113.5" -> "203.0.113.5").
 * - Normalizes IPv6 hex casing and zero compression to canonical full/compressed form.
 * - Returns null if the input is not a valid IP address.
 */
export function normalizeIpAddress(raw: string | null | undefined): NormalizedClientIp | null {
  if (!raw || typeof raw !== "string") return null;

  let candidate = raw.trim();
  // Strip IPv6 brackets if present (e.g. "[::1]:3000")
  if (candidate.startsWith("[")) {
    const closeIdx = candidate.indexOf("]");
    if (closeIdx !== -1) {
      candidate = candidate.slice(1, closeIdx);
    }
  } else if (candidate.includes(".") && candidate.includes(":") && !candidate.startsWith("::ffff:")) {
    // Strip IPv4:port (e.g. "203.0.113.5:54321")
    candidate = candidate.split(":")[0] || candidate;
  }

  // Strip IPv6 zone index (e.g. "fe80::1%eth0")
  const zoneIdx = candidate.indexOf("%");
  if (zoneIdx !== -1) {
    candidate = candidate.slice(0, zoneIdx);
  }

  // Unwrap IPv4-mapped IPv6 (e.g. ::ffff:192.0.2.128)
  if (/^::ffff:/i.test(candidate)) {
    const maybeV4 = candidate.slice(7);
    if (net.isIPv4(maybeV4)) {
      candidate = maybeV4;
    }
  }

  const version = net.isIP(candidate);
  if (version === 4) {
    return { ip: candidate, family: "IPv4" };
  }

  if (version === 6) {
    const canonicalV6 = canonicalizeIpv6(candidate);
    return canonicalV6 ? { ip: canonicalV6, family: "IPv6" } : null;
  }

  return null;
}

/**
 * Expands and lowercases an IPv6 address to a canonical 8-group representation
 * so equivalent notations (e.g. "2001:0db8::1" and "2001:db8:0:0:0:0:0:1") compare equal.
 */
function canonicalizeIpv6(ip: string): string | null {
  const lower = ip.toLowerCase();
  const halves = lower.split("::");
  if (halves.length > 2) return null;

  const parseGroups = (part: string): string[] | null => {
    if (!part) return [];
    const tokens = part.split(":");
    const groups: string[] = [];
    for (const token of tokens) {
      if (token.includes(".")) {
        // Embedded IPv4 in last 32 bits
        if (!net.isIPv4(token)) return null;
        const octets = token.split(".").map((n) => parseInt(n, 10));
        groups.push(((octets[0] << 8) | octets[1]).toString(16).padStart(4, "0"));
        groups.push(((octets[2] << 8) | octets[3]).toString(16).padStart(4, "0"));
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
        groups.push(token.padStart(4, "0"));
      }
    }
    return groups;
  };

  if (halves.length === 1) {
    const groups = parseGroups(halves[0]);
    if (!groups || groups.length !== 8) return null;
    return groups.join(":");
  }

  const left = parseGroups(halves[0]);
  const right = parseGroups(halves[1]);
  if (!left || !right || left.length + right.length >= 8) return null;

  const missing = 8 - (left.length + right.length);
  const zeros = Array.from({ length: missing }, () => "0000");
  return [...left, ...zeros, ...right].join(":");
}

/**
 * Extracts the trusted client public IP from request headers.
 *
 * Security / Trusted Proxy Handling:
 * - Does NOT blindly trust the leftmost X-Forwarded-For entry (which clients can spoof).
 * - On Vercel (`VERCEL=1`): trusts `x-vercel-forwarded-for` (edge-set, non-spoofable).
 * - Behind Cloudflare (`TRUSTED_PROXY_PLATFORM=cloudflare`): trusts `cf-connecting-ip` / `true-client-ip`.
 * - On Render / general reverse proxies: ignores unverified edge headers (preventing clients
 *   from spoofing `x-vercel-forwarded-for` or `cf-connecting-ip`) and uses rightmost
 *   trusted-hop extraction from `x-forwarded-for` (configured via `TRUSTED_PROXY_HOPS`, default 1).
 */
export function extractTrustedIpFromHeaders(headerGetter: {
  get(name: string): string | null;
}): NormalizedClientIp {
  const isVercel = process.env.VERCEL === "1" || Boolean(process.env.VERCEL_ENV);
  const trustedPlatform = (process.env.TRUSTED_PROXY_PLATFORM || "").toLowerCase();

  // 1. Authoritative platform-specific edge headers (only trusted when actually running on that platform)
  if (isVercel || trustedPlatform === "vercel") {
    const vercelIp = normalizeIpAddress(
      headerGetter.get("x-vercel-forwarded-for")?.split(",")[0]
    );
    if (vercelIp) return vercelIp;
  }

  if (trustedPlatform === "cloudflare") {
    const cfIp = normalizeIpAddress(headerGetter.get("cf-connecting-ip"));
    if (cfIp) return cfIp;

    const trueClientIp = normalizeIpAddress(headerGetter.get("true-client-ip"));
    if (trueClientIp) return trueClientIp;
  }

  // 2. X-Forwarded-For with rightmost trusted-hop selection (anti-spoofing for Render & standard proxies)
  const xff = headerGetter.get("x-forwarded-for");
  if (xff) {
    const parts = xff
      .split(",")
      .map((p) => normalizeIpAddress(p))
      .filter((p): p is NormalizedClientIp => p !== null);

    if (parts.length > 0) {
      const configuredHops = parseInt(process.env.TRUSTED_PROXY_HOPS || "1", 10);
      const trustedHops = Number.isFinite(configuredHops) && configuredHops >= 1 ? configuredHops : 1;
      // Rightmost N-th hop was appended by the trusted proxy edge, ignoring client-forged left entries
      const targetIndex = Math.max(0, parts.length - trustedHops);
      return parts[targetIndex];
    }
  }

  // 3. X-Real-IP fallback
  const realIp = normalizeIpAddress(headerGetter.get("x-real-ip"));
  if (realIp) return realIp;

  // 4. Local loopback fallback (e.g. local dev / automated unit tests)
  return { ip: "127.0.0.1", family: "IPv4" };
}

/**
 * Async helper for Next.js Server Actions and Route Handlers to obtain the
 * normalized trusted public IP of the current request.
 */
export async function getTrustedClientIp(): Promise<NormalizedClientIp> {
  try {
    const headerList = await headers();
    return extractTrustedIpFromHeaders(headerList);
  } catch {
    return { ip: "127.0.0.1", family: "IPv4" };
  }
}

/**
 * Masks an IPv4 or IPv6 address for safe UI display without exposing full raw IPs.
 */
export function maskIpAddress(ip: string | null | undefined): string {
  const normalized = normalizeIpAddress(ip);
  if (!normalized) return "Hidden";

  if (normalized.family === "IPv4") {
    const octets = normalized.ip.split(".");
    return `${octets[0]}.${octets[1]}.***.${octets[3]}`;
  }

  const groups = normalized.ip.split(":");
  return `${groups[0]}:${groups[1]}:****:${groups[7]}`;
}
