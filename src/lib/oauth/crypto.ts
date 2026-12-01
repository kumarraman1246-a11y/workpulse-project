import crypto from "crypto";
import { SignJWT, jwtVerify } from "jose";
import { AiConnectorProvider } from "@prisma/client";

const PKCE_VERIFIER_REGEX = /^[A-Za-z0-9\-._~]{43,128}$/;

export interface McpAccessTokenClaims {
  sub: string;
  jti: string;
  aud: string;
  iss: string;
  scope: string;
  client_id: string;
  provider: AiConnectorProvider;
  connection_id: string;
}

export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export function sha256Base64Url(value: string): string {
  return crypto.createHash("sha256").update(value).digest("base64url");
}

export function generateOpaqueToken(byteLength: number = 32): string {
  return crypto.randomBytes(byteLength).toString("base64url");
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Verifies an RFC 7636 PKCE S256 code_verifier against the stored code_challenge.
 */
export function verifyPkceS256(
  codeVerifier: string,
  expectedChallenge: string
): boolean {
  if (!PKCE_VERIFIER_REGEX.test(codeVerifier) || !expectedChallenge) {
    return false;
  }
  const computed = sha256Base64Url(codeVerifier);
  return timingSafeEqualStrings(computed, expectedChallenge);
}

function getSigningSecretBytes(overrideSecret?: string): Uint8Array {
  const raw =
    overrideSecret ??
    process.env.MCP_OAUTH_SIGNING_SECRET?.trim() ??
    (process.env.NODE_ENV !== "production"
      ? process.env.AUTH_SECRET?.trim() || "workpulse-dev-mcp-oauth-signing-secret-32c"
      : undefined);

  if (!raw || raw.length < 32) {
    throw new Error(
      "MCP_OAUTH_SIGNING_SECRET must be configured with at least 32 characters."
    );
  }
  return new TextEncoder().encode(raw);
}

/**
 * Signs a short-lived MCP OAuth 2.1 access token (HS256 via jose) bound to `iss` and RFC 8707 `aud`.
 */
export async function signMcpAccessToken(
  claims: McpAccessTokenClaims,
  options?: { expiresInSeconds?: number; signingSecret?: string }
): Promise<string> {
  const ttl = options?.expiresInSeconds ?? 15 * 60; // 15 minutes default
  const secretKey = getSigningSecretBytes(options?.signingSecret);

  return new SignJWT({
    scope: claims.scope,
    client_id: claims.client_id,
    provider: claims.provider,
    connection_id: claims.connection_id,
  })
    .setProtectedHeader({ alg: "HS256", typ: "at+jwt" })
    .setSubject(claims.sub)
    .setJti(claims.jti)
    .setIssuer(claims.iss)
    .setAudience(claims.aud)
    .setIssuedAt()
    .setExpirationTime(`${ttl}s`)
    .sign(secretKey);
}

/**
 * Verifies an MCP OAuth 2.1 access token, enforcing `iss`, RFC 8707 `aud`, and expiration.
 */
export async function verifyMcpAccessToken(
  token: string,
  options: { expectedIssuer: string; expectedAudience: string; signingSecret?: string }
): Promise<McpAccessTokenClaims> {
  const secretKey = getSigningSecretBytes(options.signingSecret);
  const { payload } = await jwtVerify(token, secretKey, {
    issuer: options.expectedIssuer,
    audience: options.expectedAudience,
    algorithms: ["HS256"],
  });

  if (
    typeof payload.sub !== "string" ||
    typeof payload.jti !== "string" ||
    typeof payload.client_id !== "string" ||
    typeof payload.connection_id !== "string" ||
    typeof payload.scope !== "string" ||
    typeof payload.provider !== "string"
  ) {
    throw new Error("Invalid MCP access token claims.");
  }

  return {
    sub: payload.sub,
    jti: payload.jti,
    iss: String(payload.iss),
    aud: Array.isArray(payload.aud) ? payload.aud[0] : String(payload.aud),
    scope: payload.scope,
    client_id: payload.client_id,
    provider: payload.provider as AiConnectorProvider,
    connection_id: payload.connection_id,
  };
}
