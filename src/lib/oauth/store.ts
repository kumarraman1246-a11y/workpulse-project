import {
  AiConnectorProvider,
  ConnectorConnectionStatus,
  OAuthClient,
  OAuthRegistrationType,
} from "@prisma/client";
import { prisma } from "@/lib/prisma";
import {
  resolveVerifiedProvider,
  type McpScope,
} from "@/lib/connectors/registry";
import {
  fetchAndValidateCimdMetadata,
  resolveEffectiveCimdTokenAuthMethod,
} from "./cimd";
import {
  generateOpaqueToken,
  sha256Hex,
  signMcpAccessToken,
  timingSafeEqualStrings,
  verifyMcpAccessToken,
  verifyPkceS256,
} from "./crypto";
import {
  getMcpIssuerUrl,
  getMcpResourceUri,
  OAUTH_ACCESS_TOKEN_TTL_SECONDS,
  OAUTH_CODE_TTL_MS,
  OAUTH_REFRESH_TOKEN_TTL_MS,
} from "./config";

const CIMD_CACHE_TTL_MS = 5 * 60 * 1000;

export class OAuthProtocolError extends Error {
  constructor(
    public readonly oauthError: string,
    message: string,
    public readonly statusCode: number = 400
  ) {
    super(message);
  }
}

function getStaticClientConfig(clientId: string): {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  secret?: string;
} | null {
  const parseUris = (raw?: string) =>
    (raw || "")
      .split(",")
      .map((u) => u.trim())
      .filter(Boolean);

  if (
    process.env.MCP_CHATGPT_CLIENT_ID &&
    clientId === process.env.MCP_CHATGPT_CLIENT_ID.trim()
  ) {
    const uris = parseUris(process.env.MCP_CHATGPT_STATIC_REDIRECT_URIS);
    if (uris.length === 0) return null;
    return {
      clientId,
      clientName: "ChatGPT",
      redirectUris: uris,
      secret: process.env.MCP_CHATGPT_CLIENT_SECRET?.trim(),
    };
  }

  if (
    process.env.MCP_CLAUDE_CLIENT_ID &&
    clientId === process.env.MCP_CLAUDE_CLIENT_ID.trim()
  ) {
    const uris = parseUris(process.env.MCP_CLAUDE_STATIC_REDIRECT_URIS);
    if (uris.length === 0) return null;
    return {
      clientId,
      clientName: "Claude",
      redirectUris: uris,
      secret: process.env.MCP_CLAUDE_CLIENT_SECRET?.trim(),
    };
  }

  return null;
}

/**
 * Resolves an OAuth client (STATIC, cached DCR/CIMD, or fresh CIMD fetch)
 * and enforces exact redirect_uri matching.
 */
export async function resolveAndValidateOAuthClient(
  clientId: string,
  redirectUri?: string
): Promise<OAuthClient> {
  // 1. Check server-configured static clients first
  const staticCfg = getStaticClientConfig(clientId);
  if (staticCfg) {
    if (redirectUri && !staticCfg.redirectUris.includes(redirectUri)) {
      throw new OAuthProtocolError(
        "invalid_request",
        "redirect_uri does not match registered client."
      );
    }
    const verifiedProvider = resolveVerifiedProvider({
      registrationType: OAuthRegistrationType.STATIC,
      clientId: staticCfg.clientId,
      redirectUris: staticCfg.redirectUris,
    });
    return prisma.oAuthClient.upsert({
      where: { clientId: staticCfg.clientId },
      update: {
        clientName: staticCfg.clientName,
        redirectUris: staticCfg.redirectUris,
        verifiedProvider,
        tokenEndpointAuthMethod: staticCfg.secret ? "client_secret_post" : "none",
        clientSecretHash: staticCfg.secret ? sha256Hex(staticCfg.secret) : null,
      },
      create: {
        clientId: staticCfg.clientId,
        clientName: staticCfg.clientName,
        registrationType: OAuthRegistrationType.STATIC,
        verifiedProvider,
        redirectUris: staticCfg.redirectUris,
        tokenEndpointAuthMethod: staticCfg.secret ? "client_secret_post" : "none",
        clientSecretHash: staticCfg.secret ? sha256Hex(staticCfg.secret) : null,
      },
    });
  }

  // 2. Check existing persisted DCR/CIMD client
  const existing = await prisma.oAuthClient.findUnique({
    where: { clientId },
  });

  if (existing && existing.registrationType === OAuthRegistrationType.DCR) {
    if (redirectUri && !existing.redirectUris.includes(redirectUri)) {
      throw new OAuthProtocolError(
        "invalid_request",
        "redirect_uri does not match registered client."
      );
    }
    return existing;
  }

  if (
    existing &&
    existing.registrationType === OAuthRegistrationType.CIMD &&
    existing.cimdFetchedAt &&
    Date.now() - existing.cimdFetchedAt.getTime() < CIMD_CACHE_TTL_MS
  ) {
    if (redirectUri && !existing.redirectUris.includes(redirectUri)) {
      throw new OAuthProtocolError(
        "invalid_request",
        "redirect_uri is not permitted by CIMD metadata."
      );
    }
    return existing;
  }

  // 3. CIMD fetch if clientId is an HTTPS URL
  if (clientId.startsWith("https://")) {
    let doc;
    try {
      doc = await fetchAndValidateCimdMetadata(clientId, redirectUri);
    } catch (err) {
      throw new OAuthProtocolError(
        "invalid_client",
        err instanceof Error ? err.message : "Failed to validate CIMD client."
      );
    }

    const verifiedProvider = resolveVerifiedProvider({
      registrationType: OAuthRegistrationType.CIMD,
      clientId: doc.client_id,
      redirectUris: doc.redirect_uris,
    });

    const effectiveAuthMethod = resolveEffectiveCimdTokenAuthMethod(doc);

    return prisma.oAuthClient.upsert({
      where: { clientId: doc.client_id },
      update: {
        clientName: doc.client_name || new URL(doc.client_id).hostname,
        redirectUris: doc.redirect_uris,
        tokenEndpointAuthMethod: effectiveAuthMethod,
        verifiedProvider,
        cimdMetadataJson: JSON.stringify(doc),
        cimdFetchedAt: new Date(),
      },
      create: {
        clientId: doc.client_id,
        clientName: doc.client_name || new URL(doc.client_id).hostname,
        registrationType: OAuthRegistrationType.CIMD,
        verifiedProvider,
        redirectUris: doc.redirect_uris,
        tokenEndpointAuthMethod: effectiveAuthMethod,
        cimdMetadataJson: JSON.stringify(doc),
        cimdFetchedAt: new Date(),
      },
    });
  }

  throw new OAuthProtocolError("invalid_client", "Unknown OAuth client.");
}

export async function registerDcrOAuthClient(params: {
  clientName: string;
  redirectUris: string[];
  tokenEndpointAuthMethod: "none" | "client_secret_post" | "client_secret_basic";
}): Promise<{ client: OAuthClient; clientSecret?: string }> {
  const clientId = `dcr_${generateOpaqueToken(18)}`;
  const isConfidential = params.tokenEndpointAuthMethod !== "none";
  const clientSecret = isConfidential ? generateOpaqueToken(32) : undefined;

  const verifiedProvider = resolveVerifiedProvider({
    registrationType: OAuthRegistrationType.DCR,
    clientId,
    redirectUris: params.redirectUris,
  });

  const client = await prisma.oAuthClient.create({
    data: {
      clientId,
      clientSecretHash: clientSecret ? sha256Hex(clientSecret) : null,
      registrationType: OAuthRegistrationType.DCR,
      verifiedProvider,
      clientName: params.clientName,
      redirectUris: params.redirectUris,
      tokenEndpointAuthMethod: params.tokenEndpointAuthMethod,
    },
  });

  return { client, clientSecret };
}

export function verifyClientTokenAuthentication(
  client: OAuthClient,
  presentedSecret?: string | null
): boolean {
  if (client.tokenEndpointAuthMethod === "none") {
    return true;
  }
  if (!client.clientSecretHash || !presentedSecret) {
    return false;
  }
  return timingSafeEqualStrings(
    sha256Hex(presentedSecret),
    client.clientSecretHash
  );
}

export async function issueAuthorizationCode(params: {
  userId: string;
  client: OAuthClient;
  redirectUri: string;
  resource: string;
  scopes: McpScope[];
  codeChallenge: string;
}): Promise<string> {
  const rawCode = generateOpaqueToken(32);
  await prisma.oAuthAuthorizationCode.create({
    data: {
      codeHash: sha256Hex(rawCode),
      userId: params.userId,
      clientId: params.client.clientId,
      verifiedProvider: params.client.verifiedProvider,
      redirectUri: params.redirectUri,
      resource: params.resource,
      scopes: params.scopes,
      codeChallenge: params.codeChallenge,
      codeChallengeMethod: "S256",
      expiresAt: new Date(Date.now() + OAUTH_CODE_TTL_MS),
      usedAt: null,
    },
  });
  return rawCode;
}

async function upsertActiveConnection(params: {
  userId: string;
  providerId: AiConnectorProvider;
  clientId: string;
  scopes: string[];
}) {
  const activeKey = `${params.userId}:${params.providerId}:${params.clientId}`;
  const now = new Date();

  const existing = await prisma.aiConnectorConnection.findUnique({
    where: { activeKey },
  });

  if (existing) {
    return prisma.aiConnectorConnection.update({
      where: { id: existing.id },
      data: {
        grantedScopes: params.scopes,
        status: ConnectorConnectionStatus.ACTIVE,
        lastAuthorizedAt: now,
        revokedAt: null,
      },
    });
  }

  return prisma.aiConnectorConnection.create({
    data: {
      userId: params.userId,
      providerId: params.providerId,
      oauthClientId: params.clientId,
      activeKey,
      grantedScopes: params.scopes,
      status: ConnectorConnectionStatus.ACTIVE,
      lastAuthorizedAt: now,
    },
  });
}

const UNSET_OR_NULL_USED_AT = {
  OR: [{ usedAt: null }, { usedAt: { isSet: false } }],
};

const UNSET_OR_NULL_REVOKED_AT = {
  OR: [{ revokedAt: null }, { revokedAt: { isSet: false } }],
};

async function createTokenPair(params: {
  connectionId: string;
  userId: string;
  providerId: AiConnectorProvider;
  clientId: string;
  resource: string;
  scopes: string[];
  familyId: string;
}) {
  const now = Date.now();
  const accessTokenJti = generateOpaqueToken(24);
  const rawRefreshToken = generateOpaqueToken(32);
  const accessExpiresAt = new Date(now + OAUTH_ACCESS_TOKEN_TTL_SECONDS * 1000);
  const refreshExpiresAt = new Date(now + OAUTH_REFRESH_TOKEN_TTL_MS);

  await prisma.oAuthToken.create({
    data: {
      connectionId: params.connectionId,
      userId: params.userId,
      providerId: params.providerId,
      clientId: params.clientId,
      resource: params.resource,
      scopes: params.scopes,
      familyId: params.familyId,
      accessTokenJti,
      refreshTokenHash: sha256Hex(rawRefreshToken),
      accessExpiresAt,
      refreshExpiresAt,
      usedAt: null,
      revokedAt: null,
    },
  });

  const accessToken = await signMcpAccessToken(
    {
      sub: params.userId,
      jti: accessTokenJti,
      iss: getMcpIssuerUrl(),
      aud: params.resource,
      scope: params.scopes.join(" "),
      client_id: params.clientId,
      provider: params.providerId,
      connection_id: params.connectionId,
    },
    { expiresInSeconds: OAUTH_ACCESS_TOKEN_TTL_SECONDS }
  );

  return {
    access_token: accessToken,
    token_type: "Bearer" as const,
    expires_in: OAUTH_ACCESS_TOKEN_TTL_SECONDS,
    refresh_token: rawRefreshToken,
    scope: params.scopes.join(" "),
  };
}

export async function exchangeAuthorizationCodeGrant(params: {
  client: OAuthClient;
  code: string;
  redirectUri: string;
  codeVerifier: string;
  requestedResource?: string | null;
}) {
  const codeHash = sha256Hex(params.code);
  const record = await prisma.oAuthAuthorizationCode.findUnique({
    where: { codeHash },
  });

  if (!record) {
    throw new OAuthProtocolError("invalid_grant", "Invalid authorization code.");
  }

  const now = new Date();
  // Atomic single-use consumption (no multi-doc transaction required)
  const consumed = await prisma.oAuthAuthorizationCode.updateMany({
    where: {
      id: record.id,
      ...UNSET_OR_NULL_USED_AT,
      expiresAt: { gt: now },
    },
    data: { usedAt: now },
  });

  if (consumed.count !== 1) {
    throw new OAuthProtocolError(
      "invalid_grant",
      "Authorization code has expired or already been used."
    );
  }

  if (record.clientId !== params.client.clientId) {
    throw new OAuthProtocolError("invalid_grant", "Client mismatch.");
  }
  if (record.redirectUri !== params.redirectUri) {
    throw new OAuthProtocolError("invalid_grant", "redirect_uri mismatch.");
  }

  // RFC 8707: Bind and validate resource indicator
  const targetResource = params.requestedResource?.trim().replace(/\/+$/, "");
  if (targetResource && targetResource !== record.resource) {
    throw new OAuthProtocolError("invalid_target", "Resource indicator mismatch.");
  }

  if (!verifyPkceS256(params.codeVerifier, record.codeChallenge)) {
    throw new OAuthProtocolError("invalid_grant", "PKCE verification failed.");
  }

  const connection = await upsertActiveConnection({
    userId: record.userId,
    providerId: record.verifiedProvider,
    clientId: record.clientId,
    scopes: record.scopes,
  });

  return createTokenPair({
    connectionId: connection.id,
    userId: record.userId,
    providerId: record.verifiedProvider,
    clientId: record.clientId,
    resource: record.resource,
    scopes: record.scopes,
    familyId: generateOpaqueToken(16),
  });
}

export async function exchangeRefreshTokenGrant(params: {
  client: OAuthClient;
  refreshToken: string;
  requestedScope?: string | null;
  requestedResource?: string | null;
}) {
  const tokenHash = sha256Hex(params.refreshToken);
  const existing = await prisma.oAuthToken.findUnique({
    where: { refreshTokenHash: tokenHash },
    include: { connection: true },
  });

  if (!existing) {
    throw new OAuthProtocolError("invalid_grant", "Invalid refresh token.");
  }

  if (existing.clientId !== params.client.clientId) {
    throw new OAuthProtocolError("invalid_grant", "Client mismatch.");
  }

  const now = new Date();
  // Replay detection: if already rotated or revoked, revoke the entire token family immediately
  if (existing.usedAt !== null || existing.revokedAt !== null) {
    await prisma.oAuthToken.updateMany({
      where: { familyId: existing.familyId, ...UNSET_OR_NULL_REVOKED_AT },
      data: { revokedAt: now },
    });
    throw new OAuthProtocolError(
      "invalid_grant",
      "Refresh token reuse detected; token family revoked."
    );
  }

  if (existing.refreshExpiresAt <= now) {
    throw new OAuthProtocolError("invalid_grant", "Refresh token expired.");
  }

  if (existing.connection.status !== ConnectorConnectionStatus.ACTIVE) {
    throw new OAuthProtocolError("invalid_grant", "Connection has been revoked.");
  }

  // Atomic rotation lock
  const rotated = await prisma.oAuthToken.updateMany({
    where: {
      id: existing.id,
      AND: [UNSET_OR_NULL_USED_AT, UNSET_OR_NULL_REVOKED_AT],
      refreshExpiresAt: { gt: now },
    },
    data: { usedAt: now },
  });

  if (rotated.count !== 1) {
    await prisma.oAuthToken.updateMany({
      where: { familyId: existing.familyId, ...UNSET_OR_NULL_REVOKED_AT },
      data: { revokedAt: now },
    });
    throw new OAuthProtocolError(
      "invalid_grant",
      "Concurrent refresh replay detected; token family revoked."
    );
  }

  const targetResource = params.requestedResource?.trim().replace(/\/+$/, "");
  if (targetResource && targetResource !== existing.resource) {
    throw new OAuthProtocolError("invalid_target", "Resource indicator mismatch.");
  }

  let grantedScopes = existing.scopes;
  if (params.requestedScope && params.requestedScope.trim() !== "") {
    const requested = params.requestedScope.trim().split(/\s+/).filter(Boolean);
    const allowed = new Set(existing.scopes);
    if (requested.some((s) => !allowed.has(s))) {
      throw new OAuthProtocolError(
        "invalid_scope",
        "Requested scope exceeds originally granted scopes."
      );
    }
    grantedScopes = requested;
  }

  return createTokenPair({
    connectionId: existing.connectionId,
    userId: existing.userId,
    providerId: existing.providerId,
    clientId: existing.clientId,
    resource: existing.resource,
    scopes: grantedScopes,
    familyId: existing.familyId,
  });
}

export async function revokeOAuthToken(params: {
  token: string;
  client: OAuthClient;
}): Promise<void> {
  const now = new Date();
  const refreshHash = sha256Hex(params.token);

  const byRefresh = await prisma.oAuthToken.findUnique({
    where: { refreshTokenHash: refreshHash },
  });

  let targetToken = byRefresh;
  if (!targetToken) {
    try {
      const claims = await verifyMcpAccessToken(params.token, {
        expectedIssuer: getMcpIssuerUrl(),
        expectedAudience: getMcpResourceUri(),
      });
      targetToken = await prisma.oAuthToken.findUnique({
        where: { accessTokenJti: claims.jti },
      });
    } catch {
      // RFC 7009: Invalid/unknown tokens return 200 without error
      return;
    }
  }

  if (!targetToken || targetToken.clientId !== params.client.clientId) {
    return;
  }

  await prisma.oAuthToken.updateMany({
    where: { familyId: targetToken.familyId, ...UNSET_OR_NULL_REVOKED_AT },
    data: { revokedAt: now },
  });

  await prisma.aiConnectorConnection.updateMany({
    where: {
      id: targetToken.connectionId,
      status: ConnectorConnectionStatus.ACTIVE,
    },
    data: {
      status: ConnectorConnectionStatus.REVOKED,
      activeKey: `revoked:${targetToken.connectionId}`,
      revokedAt: now,
    },
  });
}
