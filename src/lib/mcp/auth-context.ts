import { AiConnectorProvider, ConnectorConnectionStatus, Role } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { checkRateLimit } from "@/lib/rate-limit";
import { getMcpIssuerUrl, getMcpResourceUri } from "@/lib/oauth/config";
import { verifyMcpAccessToken } from "@/lib/oauth/crypto";

export interface McpAuthContext {
  userId: string;
  connectionId: string;
  providerId: AiConnectorProvider;
  clientId: string;
  scopes: string[];
}

export class McpAuthError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly oauthError: string,
    message: string
  ) {
    super(message);
  }
}

export function buildWwwAuthenticateHeader(
  error?: string,
  description?: string
): string {
  const resourceMetadataUrl = `${getMcpIssuerUrl()}/.well-known/oauth-protected-resource`;
  const parts = [`resource_metadata="${resourceMetadataUrl}"`];
  if (error) parts.push(`error="${error}"`);
  if (description) parts.push(`error_description="${description.replace(/"/g, "'")}"`);
  return `Bearer ${parts.join(", ")}`;
}

/**
 * Authenticates and authorizes an incoming /api/mcp request:
 * - Validates Bearer JWT signature, issuer, expiration, and RFC 8707 audience
 * - Verifies DB token is not revoked and connection is ACTIVE
 * - Verifies client, provider, and user ownership + FREELANCER role
 * - Enforces per-user rate limiting
 */
export async function authenticateMcpRequest(
  request: Request
): Promise<McpAuthContext> {
  const authHeader = request.headers.get("authorization");
  if (!authHeader || !authHeader.toLowerCase().startsWith("bearer ")) {
    throw new McpAuthError(401, "invalid_token", "Missing Bearer access token.");
  }

  const rawToken = authHeader.slice(7).trim();
  if (!rawToken) {
    throw new McpAuthError(401, "invalid_token", "Empty Bearer access token.");
  }

  let claims;
  try {
    claims = await verifyMcpAccessToken(rawToken, {
      expectedIssuer: getMcpIssuerUrl(),
      expectedAudience: getMcpResourceUri(),
    });
  } catch {
    throw new McpAuthError(
      401,
      "invalid_token",
      "Invalid, expired, or audience-mismatched access token."
    );
  }

  const now = new Date();
  const tokenRecord = await prisma.oAuthToken.findUnique({
    where: { accessTokenJti: claims.jti },
    include: { connection: true },
  });

  if (
    !tokenRecord ||
    tokenRecord.revokedAt !== null ||
    tokenRecord.accessExpiresAt <= now
  ) {
    throw new McpAuthError(
      401,
      "invalid_token",
      "Access token has been revoked or expired."
    );
  }

  if (
    tokenRecord.userId !== claims.sub ||
    tokenRecord.clientId !== claims.client_id ||
    tokenRecord.providerId !== claims.provider ||
    tokenRecord.resource !== claims.aud ||
    tokenRecord.connectionId !== claims.connection_id
  ) {
    throw new McpAuthError(
      401,
      "invalid_token",
      "Token ownership or resource binding mismatch."
    );
  }

  if (
    tokenRecord.connection.status !== ConnectorConnectionStatus.ACTIVE ||
    tokenRecord.connection.revokedAt !== null ||
    tokenRecord.connection.userId !== claims.sub ||
    tokenRecord.connection.providerId !== claims.provider ||
    tokenRecord.connection.oauthClientId !== claims.client_id
  ) {
    throw new McpAuthError(
      401,
      "invalid_token",
      "Connector connection is no longer active."
    );
  }

  const user = await prisma.user.findUnique({
    where: { id: claims.sub },
    select: { id: true, role: true, roleSelected: true },
  });

  if (!user || !user.roleSelected || user.role !== Role.FREELANCER) {
    throw new McpAuthError(
      403,
      "insufficient_scope",
      "Only active freelancer accounts may access WorkPulse MCP tools."
    );
  }

  const limitPerMin = Math.max(
    10,
    parseInt(process.env.MCP_RATE_LIMIT_PER_MIN || "60", 10) || 60
  );
  const rl = await checkRateLimit(`mcp-tools:${claims.sub}`, {
    limit: limitPerMin,
    windowMs: 60_000,
  });
  if (!rl.success) {
    throw new McpAuthError(
      429,
      "rate_limit_exceeded",
      "Too many MCP requests. Please slow down."
    );
  }

  // Non-blocking lastUsedAt update
  prisma.aiConnectorConnection
    .update({
      where: { id: tokenRecord.connectionId },
      data: { lastUsedAt: now },
    })
    .catch(() => {});

  return {
    userId: claims.sub,
    connectionId: tokenRecord.connectionId,
    providerId: tokenRecord.providerId,
    clientId: tokenRecord.clientId,
    scopes: tokenRecord.scopes,
  };
}

export function assertHasScope(
  auth: McpAuthContext,
  requiredScopes: string[]
): boolean {
  const granted = new Set(auth.scopes);
  return requiredScopes.every((s) => granted.has(s));
}
