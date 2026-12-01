/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  AiConnectorProvider,
  ConnectorConnectionStatus,
  OAuthRegistrationType,
  Role,
} from "@prisma/client";
import { GET as getProtectedResourceMeta } from "@/app/.well-known/oauth-protected-resource/route";
import { GET as getAuthServerMeta } from "@/app/.well-known/oauth-authorization-server/route";
import { POST as postConsent } from "@/app/api/oauth/consent/route";
import { POST as postRegister } from "@/app/api/oauth/register/route";
import { POST as postToken } from "@/app/api/oauth/token/route";
import { POST as postRevoke } from "@/app/api/oauth/revoke/route";
import { getCurrentUser } from "@/lib/session";
import { prisma } from "@/lib/prisma";
import { createConsentStateToken, buildAuthorizationRedirectUrl } from "./config";
import { sha256Base64Url, sha256Hex, verifyMcpAccessToken } from "./crypto";

vi.mock("@/lib/session", () => ({
  getCurrentUser: vi.fn(),
}));

vi.mock("@/lib/rate-limit", () => ({
  getClientIp: vi.fn(async () => "203.0.113.10"),
  checkRateLimit: vi.fn(async () => ({
    success: true,
    limit: 30,
    remaining: 29,
    resetAt: Date.now() + 60_000,
  })),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    oAuthClient: {
      findUnique: vi.fn(),
      create: vi.fn(),
      upsert: vi.fn(),
    },
    oAuthAuthorizationCode: {
      create: vi.fn(),
      findUnique: vi.fn(),
      updateMany: vi.fn(),
    },
    aiConnectorConnection: {
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    oAuthToken: {
      create: vi.fn(),
      findUnique: vi.fn(),
      updateMany: vi.fn(),
    },
  },
}));

describe("Phase 2: OAuth 2.1 Authorization Server Security & Flows", () => {
  const freelancerId = "507f1f77bcf86cd799439011";
  const otherUserId = "507f1f77bcf86cd799439099";
  const issuer = "https://workpulse.example.com";
  const resource = "https://workpulse.example.com/api/mcp";
  const dcrClientId = "dcr_client_123";
  const redirectUri = "https://client.example.com/callback";

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.MCP_ISSUER_URL = issuer;
    process.env.MCP_RESOURCE_URI = resource;
    process.env.MCP_OAUTH_SIGNING_SECRET =
      "test-mcp-oauth-signing-secret-at-least-32-chars";

    (getCurrentUser as any).mockResolvedValue({
      id: freelancerId,
      email: "freelancer@example.com",
      role: Role.FREELANCER,
      roleSelected: true,
    });
  });

  it("publishes accurate RFC 9728 and RFC 8414 discovery metadata", async () => {
    const prRes = await getProtectedResourceMeta();
    const prJson = await prRes.json();
    expect(prRes.status).toBe(200);
    expect(prJson.resource).toBe(resource);
    expect(prJson.authorization_servers).toEqual([issuer]);

    const asRes = await getAuthServerMeta();
    const asJson = await asRes.json();
    expect(asRes.status).toBe(200);
    expect(asJson.issuer).toBe(issuer);
    expect(asJson.code_challenge_methods_supported).toEqual(["S256"]);
    expect(asJson.client_id_metadata_document_supported).toBe(true);
    expect(asJson.authorization_response_iss_parameter_supported).toBe(true);
  });

  it("registers DCR clients strictly as CUSTOM_MCP and rejects invalid redirect URIs", async () => {
    const badRes = await postRegister(
      new Request("https://workpulse.example.com/api/oauth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "ChatGPT",
          redirect_uris: ["http://evil.example.com/cb"],
        }),
      })
    );
    expect(badRes.status).toBe(400);

    (prisma.oAuthClient.create as any).mockResolvedValue({
      clientId: dcrClientId,
      clientName: "ChatGPT",
      redirectUris: [redirectUri],
      tokenEndpointAuthMethod: "none",
      verifiedProvider: AiConnectorProvider.CUSTOM_MCP,
    });

    const okRes = await postRegister(
      new Request("https://workpulse.example.com/api/oauth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "ChatGPT",
          redirect_uris: [redirectUri],
          token_endpoint_auth_method: "none",
        }),
      })
    );
    expect(okRes.status).toBe(201);
    expect(prisma.oAuthClient.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          verifiedProvider: AiConnectorProvider.CUSTOM_MCP,
        }),
      })
    );
  });

  it("enforces authentication, FREELANCER role, cross-user consent binding, and RFC 9207 iss on consent", async () => {
    const consentToken = createConsentStateToken({
      userId: freelancerId,
      clientId: dcrClientId,
      redirectUri,
      resource,
      scopes: ["mcp:profile:read", "mcp:jobs:read"],
      codeChallenge: "challenge-123",
      codeChallengeMethod: "S256",
      state: "xyz",
    });

    // Unauthenticated rejected
    (getCurrentUser as any).mockResolvedValueOnce(null);
    const unauthRes = await postConsent(
      new Request("https://workpulse.example.com/api/oauth/consent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ consentToken, decision: "approve" }),
      })
    );
    expect(unauthRes.status).toBe(401);

    // CLIENT role rejected
    (getCurrentUser as any).mockResolvedValueOnce({
      id: freelancerId,
      role: Role.CLIENT,
      roleSelected: true,
    });
    const clientRoleRes = await postConsent(
      new Request("https://workpulse.example.com/api/oauth/consent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ consentToken, decision: "approve" }),
      })
    );
    expect(clientRoleRes.status).toBe(403);

    // Cross-user consent token rejected
    (getCurrentUser as any).mockResolvedValueOnce({
      id: otherUserId,
      role: Role.FREELANCER,
      roleSelected: true,
    });
    const crossUserRes = await postConsent(
      new Request("https://workpulse.example.com/api/oauth/consent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ consentToken, decision: "approve" }),
      })
    );
    expect(crossUserRes.status).toBe(400);

    // Deny decision includes RFC 9207 `iss`
    (prisma.oAuthClient.findUnique as any).mockResolvedValue({
      clientId: dcrClientId,
      registrationType: OAuthRegistrationType.DCR,
      verifiedProvider: AiConnectorProvider.CUSTOM_MCP,
      redirectUris: [redirectUri],
      tokenEndpointAuthMethod: "none",
    });
    const denyRes = await postConsent(
      new Request("https://workpulse.example.com/api/oauth/consent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ consentToken, decision: "deny" }),
      })
    );
    const denyJson = await denyRes.json();
    expect(denyRes.status).toBe(200);
    expect(denyJson.redirectTo).toContain("error=access_denied");
    expect(denyJson.redirectTo).toContain(`iss=${encodeURIComponent(issuer)}`);

    // Approve decision issues hashed code and includes RFC 9207 `iss`
    (prisma.oAuthAuthorizationCode.create as any).mockResolvedValue({});
    const approveRes = await postConsent(
      new Request("https://workpulse.example.com/api/oauth/consent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ consentToken, decision: "approve" }),
      })
    );
    const approveJson = await approveRes.json();
    expect(approveRes.status).toBe(200);
    expect(approveJson.redirectTo).toContain("code=");
    expect(approveJson.redirectTo).toContain("state=xyz");
    expect(approveJson.redirectTo).toContain(`iss=${encodeURIComponent(issuer)}`);

    // Direct helper check for error redirect with iss
    const errUrl = buildAuthorizationRedirectUrl(redirectUri, {
      error: "invalid_target",
      state: "s1",
    });
    expect(errUrl).toContain(`iss=${encodeURIComponent(issuer)}`);

    // Tampered consent token (e.g. altered codeChallengeMethod) must be rejected
    const [enc, sig] = consentToken.split(".");
    const decoded = JSON.parse(Buffer.from(enc, "base64url").toString("utf8"));
    decoded.codeChallengeMethod = "plain";
    const tampered = `${Buffer.from(JSON.stringify(decoded)).toString("base64url")}.${sig}`;
    const tamperedRes = await postConsent(
      new Request("https://workpulse.example.com/api/oauth/consent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ consentToken: tampered, decision: "approve" }),
      })
    );
    expect(tamperedRes.status).toBe(400);
  });

  it("enforces PKCE S256, RFC 8707 resource binding, single-use code, and client isolation on token exchange", async () => {
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const challenge = sha256Base64Url(verifier);
    const rawCode = "auth-code-123";

    (prisma.oAuthClient.findUnique as any).mockResolvedValue({
      clientId: dcrClientId,
      registrationType: OAuthRegistrationType.DCR,
      verifiedProvider: AiConnectorProvider.CUSTOM_MCP,
      redirectUris: [redirectUri],
      tokenEndpointAuthMethod: "none",
    });

    (prisma.oAuthAuthorizationCode.findUnique as any).mockResolvedValue({
      id: "code-id-1",
      codeHash: sha256Hex(rawCode),
      userId: freelancerId,
      clientId: dcrClientId,
      verifiedProvider: AiConnectorProvider.CUSTOM_MCP,
      redirectUri,
      resource,
      scopes: ["mcp:profile:read"],
      codeChallenge: challenge,
      expiresAt: new Date(Date.now() + 60_000),
      usedAt: null,
    });
    (prisma.oAuthAuthorizationCode.updateMany as any).mockResolvedValue({ count: 1 });

    // Invalid resource rejected (RFC 8707)
    const badResourceRes = await postToken(
      new Request("https://workpulse.example.com/api/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          grant_type: "authorization_code",
          client_id: dcrClientId,
          code: rawCode,
          redirect_uri: redirectUri,
          code_verifier: verifier,
          resource: "https://workpulse.example.com/api/other",
        }),
      })
    );
    expect(badResourceRes.status).toBe(400);
    expect((await badResourceRes.json()).error).toBe("invalid_target");

    // Wrong PKCE verifier rejected
    const badPkceRes = await postToken(
      new Request("https://workpulse.example.com/api/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          grant_type: "authorization_code",
          client_id: dcrClientId,
          code: rawCode,
          redirect_uri: redirectUri,
          code_verifier: "wrong-verifier-with-valid-length-1234567890123",
          resource,
        }),
      })
    );
    expect(badPkceRes.status).toBe(400);
    expect((await badPkceRes.json()).error).toBe("invalid_grant");

    // Valid exchange issues audience-bound JWT access token + opaque refresh token
    (prisma.aiConnectorConnection.findUnique as any).mockResolvedValue(null);
    (prisma.aiConnectorConnection.create as any).mockResolvedValue({
      id: "conn-1",
      status: ConnectorConnectionStatus.ACTIVE,
    });
    (prisma.oAuthToken.create as any).mockResolvedValue({});

    const okRes = await postToken(
      new Request("https://workpulse.example.com/api/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          grant_type: "authorization_code",
          client_id: dcrClientId,
          code: rawCode,
          redirect_uri: redirectUri,
          code_verifier: verifier,
          resource,
        }),
      })
    );
    expect(okRes.status).toBe(200);
    const tokenJson = await okRes.json();
    expect(tokenJson.access_token).toBeTruthy();
    expect(tokenJson.refresh_token).toBeTruthy();

    const claims = await verifyMcpAccessToken(tokenJson.access_token, {
      expectedIssuer: issuer,
      expectedAudience: resource,
    });
    expect(claims.sub).toBe(freelancerId);
    expect(claims.aud).toBe(resource);

    // Reused / expired authorization code rejected
    (prisma.oAuthAuthorizationCode.updateMany as any).mockResolvedValue({ count: 0 });
    const replayCodeRes = await postToken(
      new Request("https://workpulse.example.com/api/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          grant_type: "authorization_code",
          client_id: dcrClientId,
          code: rawCode,
          redirect_uri: redirectUri,
          code_verifier: verifier,
          resource,
        }),
      })
    );
    expect(replayCodeRes.status).toBe(400);
    expect((await replayCodeRes.json()).error).toBe("invalid_grant");
  });

  it("rotates refresh tokens, revokes token family on replay, and supports RFC 7009 revocation", async () => {
    const rawRefresh = "refresh-token-1";

    (prisma.oAuthClient.findUnique as any).mockResolvedValue({
      clientId: dcrClientId,
      registrationType: OAuthRegistrationType.DCR,
      verifiedProvider: AiConnectorProvider.CUSTOM_MCP,
      redirectUris: [redirectUri],
      tokenEndpointAuthMethod: "none",
    });

    // Valid refresh rotation
    (prisma.oAuthToken.findUnique as any).mockResolvedValue({
      id: "tok-1",
      connectionId: "conn-1",
      userId: freelancerId,
      providerId: AiConnectorProvider.CUSTOM_MCP,
      clientId: dcrClientId,
      resource,
      scopes: ["mcp:profile:read"],
      familyId: "fam-1",
      refreshTokenHash: sha256Hex(rawRefresh),
      refreshExpiresAt: new Date(Date.now() + 60_000),
      usedAt: null,
      revokedAt: null,
      connection: { status: ConnectorConnectionStatus.ACTIVE },
    });
    (prisma.oAuthToken.updateMany as any).mockResolvedValue({ count: 1 });
    (prisma.oAuthToken.create as any).mockResolvedValue({});

    const rotateRes = await postToken(
      new Request("https://workpulse.example.com/api/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          grant_type: "refresh_token",
          client_id: dcrClientId,
          refresh_token: rawRefresh,
          resource,
        }),
      })
    );
    expect(rotateRes.status).toBe(200);

    // Replay of used refresh token revokes entire familyId
    (prisma.oAuthToken.findUnique as any).mockResolvedValue({
      id: "tok-1",
      connectionId: "conn-1",
      userId: freelancerId,
      providerId: AiConnectorProvider.CUSTOM_MCP,
      clientId: dcrClientId,
      resource,
      scopes: ["mcp:profile:read"],
      familyId: "fam-1",
      refreshTokenHash: sha256Hex(rawRefresh),
      refreshExpiresAt: new Date(Date.now() + 60_000),
      usedAt: new Date(),
      revokedAt: null,
      connection: { status: ConnectorConnectionStatus.ACTIVE },
    });

    const replayRes = await postToken(
      new Request("https://workpulse.example.com/api/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          grant_type: "refresh_token",
          client_id: dcrClientId,
          refresh_token: rawRefresh,
          resource,
        }),
      })
    );
    expect(replayRes.status).toBe(400);
    expect(prisma.oAuthToken.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          familyId: "fam-1",
          OR: [{ revokedAt: null }, { revokedAt: { isSet: false } }],
        },
      })
    );

    // RFC 7009 revocation marks family & connection REVOKED
    (prisma.aiConnectorConnection.updateMany as any).mockResolvedValue({ count: 1 });
    const revokeRes = await postRevoke(
      new Request("https://workpulse.example.com/api/oauth/revoke", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          token: rawRefresh,
          client_id: dcrClientId,
        }),
      })
    );
    expect(revokeRes.status).toBe(200);
    expect(prisma.aiConnectorConnection.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "conn-1", status: ConnectorConnectionStatus.ACTIVE },
        data: expect.objectContaining({
          status: ConnectorConnectionStatus.REVOKED,
          activeKey: "revoked:conn-1",
        }),
      })
    );
  });
});
