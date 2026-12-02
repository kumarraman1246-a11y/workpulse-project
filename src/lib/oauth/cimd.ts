import dns from "dns";
import https from "https";
import net from "net";
import { z } from "zod";

const CIMD_FETCH_TIMEOUT_MS = 3_000;
const CIMD_MAX_BYTES = 64 * 1024; // 64 KB max metadata document

export const SUPPORTED_SERVER_TOKEN_AUTH_METHODS = [
  "none",
  "client_secret_post",
  "client_secret_basic",
] as const;

export const KNOWN_CIMD_TOKEN_AUTH_METHODS = [
  ...SUPPORTED_SERVER_TOKEN_AUTH_METHODS,
  "private_key_jwt",
] as const;

export type SupportedServerTokenAuthMethod =
  (typeof SUPPORTED_SERVER_TOKEN_AUTH_METHODS)[number];

export const CimdMetadataSchema = z.object({
  client_id: z.string().url(),
  client_name: z.string().trim().min(1).max(120).optional(),
  client_uri: z.string().url().optional(),
  logo_uri: z.string().url().optional(),
  redirect_uris: z.array(z.string().min(1).max(2048)).min(1).max(20),
  token_endpoint_auth_method: z.enum(KNOWN_CIMD_TOKEN_AUTH_METHODS).default("none"),
  token_endpoint_auth_methods_supported: z
    .array(z.enum(KNOWN_CIMD_TOKEN_AUTH_METHODS))
    .min(1)
    .max(10)
    .optional(),
  token_endpoint_auth_signing_alg: z.string().trim().min(1).max(40).optional(),
  jwks_uri: z.string().url().optional(),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
  scope: z.string().max(1000).optional(),
});

export type CimdMetadata = z.infer<typeof CimdMetadataSchema>;

/**
 * Resolves the effective token endpoint authentication method supported by
 * WorkPulse (`none`, `client_secret_post`, `client_secret_basic`).
 *
 * If a CIMD client declares `private_key_jwt` as its primary method but also
 * advertises `"none"` in `token_endpoint_auth_methods_supported` (e.g. ChatGPT),
 * WorkPulse negotiates `"none"` (with mandatory PKCE S256). Clients that strictly
 * require `private_key_jwt` without `"none"` are rejected.
 */
export function resolveEffectiveCimdTokenAuthMethod(
  doc: CimdMetadata
): SupportedServerTokenAuthMethod {
  if (
    doc.token_endpoint_auth_method === "none" ||
    doc.token_endpoint_auth_method === "client_secret_post" ||
    doc.token_endpoint_auth_method === "client_secret_basic"
  ) {
    return doc.token_endpoint_auth_method;
  }

  if (
    doc.token_endpoint_auth_method === "private_key_jwt" &&
    doc.token_endpoint_auth_methods_supported?.includes("none")
  ) {
    return "none";
  }

  throw new Error(
    "CIMD client requires private_key_jwt, which is not supported by this authorization server."
  );
}

export interface CimdFetchDeps {
  lookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  fetchImpl?: (
    url: URL,
    pinnedIp: { address: string; family: number }
  ) => Promise<{ status: number; bodyText: string }>;
}

function ipv4ToInt(ip: string): number {
  const parts = ip.split(".").map((n) => parseInt(n, 10));
  return (
    ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0
  );
}

function isBlockedIpv4(ip: string): boolean {
  const num = ipv4ToInt(ip);
  const inRange = (cidrBase: string, prefixBits: number) => {
    const mask = prefixBits === 0 ? 0 : (~0 << (32 - prefixBits)) >>> 0;
    return (num & mask) === (ipv4ToInt(cidrBase) & mask);
  };

  return (
    inRange("0.0.0.0", 8) ||
    inRange("10.0.0.0", 8) ||
    inRange("100.64.0.0", 10) ||
    inRange("127.0.0.0", 8) ||
    inRange("169.254.0.0", 16) ||
    inRange("172.16.0.0", 12) ||
    inRange("192.0.0.0", 24) ||
    inRange("192.168.0.0", 16) ||
    inRange("198.18.0.0", 15) ||
    inRange("224.0.0.0", 4) ||
    inRange("240.0.0.0", 4)
  );
}

function isBlockedIpv6(ip: string): boolean {
  const lower = ip.toLowerCase().split("%")[0];
  if (lower.startsWith("::ffff:")) {
    const v4 = lower.slice(7);
    if (net.isIPv4(v4)) return isBlockedIpv4(v4);
  }
  if (lower === "::" || lower === "::1") return true;
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true;
  if (/^fe[89ab]/.test(lower)) return true;
  if (lower.startsWith("ff")) return true;
  return false;
}

/**
 * Returns true if the IP is loopback, private, link-local, metadata, or reserved.
 */
export function isBlockedIpAddress(rawIp: string): boolean {
  const version = net.isIP(rawIp);
  if (version === 4) return isBlockedIpv4(rawIp);
  if (version === 6) return isBlockedIpv6(rawIp);
  return true;
}

/**
 * Validates a CIMD `client_id` URL (HTTPS required, no credentials, no IP literals or internal hostnames).
 */
export function validateCimdUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid CIMD client_id URL.");
  }

  if (parsed.protocol !== "https:") {
    throw new Error("CIMD client_id URL must use HTTPS.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("CIMD client_id URL must not contain credentials.");
  }
  if (parsed.hash) {
    throw new Error("CIMD client_id URL must not contain a fragment.");
  }

  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    net.isIP(host) !== 0
  ) {
    throw new Error("CIMD client_id hostname is not allowed.");
  }

  return parsed;
}

/**
 * Validates an OAuth redirect URI (HTTPS required, or loopback HTTP for CLI clients).
 */
export function validateOAuthRedirectUri(
  rawUri: string,
  options?: { allowLoopbackHttp?: boolean }
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUri);
  } catch {
    return false;
  }

  if (parsed.hash || parsed.username || parsed.password) {
    return false;
  }

  if (parsed.protocol === "https:") {
    return true;
  }

  if (
    options?.allowLoopbackHttp !== false &&
    parsed.protocol === "http:" &&
    (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
  ) {
    return true;
  }

  return false;
}

/**
 * Creates a Node.js `net.LookupFunction` pinned to an already-validated IP address.
 * Supports both `opts.all === true` (Node.js 20+ `lookupAndConnectMultiple`) and
 * single-address callback mode.
 */
export function createPinnedLookup(pinnedIp: {
  address: string;
  family: number;
}) {
  return (
    _host: string,
    opts: dns.LookupOptions,
    cb: (
      err: NodeJS.ErrnoException | null,
      address: string | dns.LookupAddress[],
      family?: number
    ) => void
  ) => {
    if (opts?.all) {
      cb(null, [{ address: pinnedIp.address, family: pinnedIp.family }]);
    } else {
      cb(null, pinnedIp.address, pinnedIp.family);
    }
  };
}

/**
 * Performs an HTTPS GET pinned directly to the already-validated IP address
 * (preventing TOCTOU DNS rebinding), disabling redirects and enforcing size/timeout limits.
 */
function pinnedHttpsGet(
  parsedUrl: URL,
  pinnedIp: { address: string; family: number }
): Promise<{ status: number; bodyText: string }> {
  return new Promise((resolve, reject) => {
    const port = parsedUrl.port ? Number(parsedUrl.port) : 443;
    const pinnedLookup = createPinnedLookup(pinnedIp);
    const req = https.request(
      {
        hostname: parsedUrl.hostname,
        port,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: "GET",
        servername: parsedUrl.hostname, // TLS SNI
        lookup: pinnedLookup as never,
        headers: {
          Host: parsedUrl.host,
          Accept: "application/json",
        },
        timeout: CIMD_FETCH_TIMEOUT_MS,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        // Block HTTP redirects (3xx) to prevent SSRF bypass
        if (status >= 300 && status < 400) {
          res.resume();
          reject(new Error("CIMD metadata fetch must not follow HTTP redirects."));
          return;
        }

        const contentLength = res.headers["content-length"];
        if (contentLength && Number(contentLength) > CIMD_MAX_BYTES) {
          res.resume();
          reject(new Error("CIMD metadata response exceeds maximum allowed size."));
          return;
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;

        res.on("data", (chunk: Buffer) => {
          totalBytes += chunk.byteLength;
          if (totalBytes > CIMD_MAX_BYTES) {
            req.destroy();
            reject(new Error("CIMD metadata response exceeds maximum allowed size."));
            return;
          }
          chunks.push(chunk);
        });

        res.on("end", () => {
          resolve({
            status,
            bodyText: Buffer.concat(chunks).toString("utf8"),
          });
        });

        res.on("error", () => {
          reject(new Error("Failed to read CIMD metadata response."));
        });
      }
    );

    req.on("timeout", () => {
      req.destroy();
      reject(new Error("CIMD metadata fetch timed out."));
    });

    req.on("error", (err) => {
      if (
        err.message.includes("timed out") ||
        err.message.includes("maximum allowed size") ||
        err.message.includes("redirects")
      ) {
        reject(err);
      } else {
        reject(new Error("Failed to fetch CIMD metadata document."));
      }
    });

    req.end();
  });
}

/**
 * Safely fetches and validates a Client ID Metadata Document (CIMD) using
 * DNS-pinned TLS connections (protecting against DNS rebinding), redirect blocking,
 * timeout, size-limit, and redirect_uri checks.
 */
export async function fetchAndValidateCimdMetadata(
  clientIdUrl: string,
  requestedRedirectUri?: string,
  deps?: CimdFetchDeps
): Promise<CimdMetadata> {
  const parsedUrl = validateCimdUrl(clientIdUrl);

  const lookupFn =
    deps?.lookup ??
    (async (hostname: string) =>
      dns.promises.lookup(hostname, { all: true }));

  const resolved = await lookupFn(parsedUrl.hostname);
  if (!resolved || resolved.length === 0) {
    throw new Error("CIMD hostname did not resolve to any IP address.");
  }
  for (const entry of resolved) {
    if (isBlockedIpAddress(entry.address)) {
      throw new Error("CIMD hostname resolved to a blocked private or loopback IP.");
    }
  }

  const pinnedIp = resolved[0];
  const fetchFn = deps?.fetchImpl ?? pinnedHttpsGet;
  const result = await fetchFn(parsedUrl, pinnedIp);

  if (result.status < 200 || result.status >= 300) {
    throw new Error(`CIMD metadata fetch returned HTTP ${result.status}.`);
  }

  let jsonBody: unknown;
  try {
    jsonBody = JSON.parse(result.bodyText);
  } catch {
    throw new Error("CIMD metadata document is not valid JSON.");
  }

  const parsed = CimdMetadataSchema.safeParse(jsonBody);
  if (!parsed.success) {
    throw new Error("CIMD metadata document failed schema validation.");
  }

  const doc = parsed.data;
  if (doc.client_id !== clientIdUrl) {
    throw new Error("CIMD metadata client_id does not match requested URL.");
  }

  if (doc.jwks_uri) {
    validateCimdUrl(doc.jwks_uri);
  }
  if (doc.client_uri && new URL(doc.client_uri).protocol !== "https:") {
    throw new Error("CIMD metadata client_uri must use HTTPS.");
  }
  if (doc.logo_uri && new URL(doc.logo_uri).protocol !== "https:") {
    throw new Error("CIMD metadata logo_uri must use HTTPS.");
  }

  // Ensure a mutually supported token endpoint auth method exists
  resolveEffectiveCimdTokenAuthMethod(doc);

  for (const uri of doc.redirect_uris) {
    if (!validateOAuthRedirectUri(uri)) {
      throw new Error("CIMD metadata contains an invalid redirect_uri.");
    }
  }

  if (
    requestedRedirectUri &&
    !doc.redirect_uris.includes(requestedRedirectUri)
  ) {
    throw new Error("Requested redirect_uri is not permitted by CIMD metadata.");
  }

  return doc;
}
