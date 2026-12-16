import crypto from "crypto";
import { MCP_SCOPES, type McpScope } from "@/lib/connectors/registry";
import { generateOpaqueToken, timingSafeEqualStrings } from "./crypto";

export const OAUTH_CODE_TTL_MS = 60 * 1000; // 60 seconds
export const OAUTH_ACCESS_TOKEN_TTL_SECONDS = 15 * 60; // 15 minutes
export const OAUTH_REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const OAUTH_CONSENT_TTL_MS = 10 * 60 * 1000; // 10 minutes

export function getMcpIssuerUrl(): string {
  const raw =
    process.env.MCP_ISSUER_URL?.trim() ||
    process.env.APP_URL?.trim() ||
    process.env.NEXTAUTH_URL?.trim() ||
    (process.env.NODE_ENV !== "production" ? "http://localhost:3000" : "");

  if (!raw) {
    throw new Error("MCP_ISSUER_URL must be configured in production.");
  }
  return raw.replace(/\/+$/, "");
}

export function getMcpResourceUri(): string {
  const explicit = process.env.MCP_RESOURCE_URI?.trim();
  if (explicit) {
    return explicit.replace(/\/+$/, "");
  }
  return `${getMcpIssuerUrl()}/api/mcp`;
}

/**
 * Validates RFC 8707 `resource` parameter against the canonical WorkPulse MCP resource URI.
 */
export function validateRequestedResource(
  rawResource?: string | null
): string | null {
  const canonical = getMcpResourceUri();
  if (!rawResource || rawResource.trim() === "") {
    return canonical;
  }
  const normalized = rawResource.trim().replace(/\/+$/, "");
  return normalized === canonical ? canonical : null;
}

/**
 * Parses and validates requested OAuth scopes against MCP_SCOPES.
 */
export function parseAndValidateScopes(
  rawScope?: string | null
): McpScope[] | null {
  if (!rawScope || rawScope.trim() === "") {
    return [...MCP_SCOPES];
  }
  const tokens = rawScope
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) {
    return [...MCP_SCOPES];
  }

  const allowed = new Set<string>(MCP_SCOPES);
  const unique: McpScope[] = [];
  for (const token of tokens) {
    if (!allowed.has(token)) {
      return null;
    }
    if (!unique.includes(token as McpScope)) {
      unique.push(token as McpScope);
    }
  }
  return unique;
}

/**
 * Appends OAuth 2.1 response parameters AND RFC 9207 `iss` parameter to a validated redirect_uri.
 */
export function buildAuthorizationRedirectUrl(
  redirectUri: string,
  params: Record<string, string | undefined>
): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") {
      url.searchParams.set(key, value);
    }
  }
  // RFC 9207: Always include `iss` on both success and error authorization responses
  url.searchParams.set("iss", getMcpIssuerUrl());
  return url.toString();
}

export interface ConsentTokenPayload {
  requestId: string;
  userId: string;
  clientId: string;
  redirectUri: string;
  resource: string;
  scopes: McpScope[];
  codeChallenge: string;              
  codeChallengeMethod: "S256";
  state?: string;
  exp: number;
}

function getConsentHmacSecret(): string {
  const secret =
    process.env.MCP_OAUTH_SIGNING_SECRET?.trim() ||
    (process.env.NODE_ENV !== "production"
      ? process.env.AUTH_SECRET?.trim() || "workpulse-dev-mcp-consent-hmac-secret-32c"
      : undefined);

  if (!secret || secret.length < 32) {
    throw new Error("MCP_OAUTH_SIGNING_SECRET must be configured.");
  }
  return secret;
}

export function createConsentStateToken(
  payload: Omit<ConsentTokenPayload, "exp" | "requestId"> & { requestId?: string }
): string {
  const fullPayload: ConsentTokenPayload = {
    ...payload,
    requestId: payload.requestId || generateOpaqueToken(16),
    exp: Date.now() + OAUTH_CONSENT_TTL_MS,
  };
  const encoded = Buffer.from(JSON.stringify(fullPayload), "utf8").toString(
    "base64url"
  );
  const sig = crypto
    .createHmac("sha256", getConsentHmacSecret())
    .update(encoded)
    .digest("base64url");
  return `${encoded}.${sig}`;
}

export function verifyConsentStateToken(
  token: string
): ConsentTokenPayload | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  if (!encoded || !sig) return null;

  const expectedSig = crypto
    .createHmac("sha256", getConsentHmacSecret())
    .update(encoded)
    .digest("base64url");

  if (!timingSafeEqualStrings(sig, expectedSig)) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8")
    ) as ConsentTokenPayload;
    if (
      !parsed ||
      typeof parsed.exp !== "number" ||
      Date.now() > parsed.exp ||
      typeof parsed.requestId !== "string" ||
      parsed.requestId.length < 16 ||
      parsed.codeChallengeMethod !== "S256" ||
      typeof parsed.codeChallenge !== "string" ||
      typeof parsed.userId !== "string" ||
      typeof parsed.clientId !== "string" ||
      typeof parsed.redirectUri !== "string" ||
      typeof parsed.resource !== "string" ||
      !Array.isArray(parsed.scopes)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}
