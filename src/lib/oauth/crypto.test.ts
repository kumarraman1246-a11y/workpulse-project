import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { AiConnectorProvider, OAuthRegistrationType } from "@prisma/client";
import {
  generateOpaqueToken,
  sha256Base64Url,
  sha256Hex,
  signMcpAccessToken,
  timingSafeEqualStrings,
  verifyMcpAccessToken,
  verifyPkceS256,
} from "./crypto";
import { resolveVerifiedProvider } from "@/lib/connectors/registry";

describe("OAuth Crypto & Provider Identity Verification", () => {
  const testSecret = "test-mcp-oauth-signing-secret-at-least-32-chars";
  const issuer = "https://workpulse.example.com";
  const audience = "https://workpulse.example.com/api/mcp";

  const origEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...origEnv };
  });

  afterEach(() => {
    process.env = origEnv;
  });

  it("computes deterministic SHA-256 hex/base64url hashes and unique opaque tokens", () => {
    const h1 = sha256Hex("sample-token");
    const h2 = sha256Hex("sample-token");
    expect(h1).toBe(h2);
    expect(h1).toHaveLength(64);

    const t1 = generateOpaqueToken(32);
    const t2 = generateOpaqueToken(32);
    expect(t1).not.toBe(t2);
    expect(t1.length).toBeGreaterThanOrEqual(40);
    expect(timingSafeEqualStrings(h1, h2)).toBe(true);
    expect(timingSafeEqualStrings(h1, "short")).toBe(false);
  });

  it("validates RFC 7636 PKCE S256 code_verifier against code_challenge", () => {
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const challenge = sha256Base64Url(verifier);

    expect(verifyPkceS256(verifier, challenge)).toBe(true);
    expect(verifyPkceS256("wrong-verifier-with-valid-length-1234567890123", challenge)).toBe(false);
    expect(verifyPkceS256("too-short", challenge)).toBe(false);
    expect(verifyPkceS256("invalid chars !@# $%^ &*() 12345678901234567890123456", challenge)).toBe(false);
  });

  it("signs and verifies MCP access tokens with strict issuer and RFC 8707 audience checks", async () => {
    const jwt = await signMcpAccessToken(
      {
        sub: "507f1f77bcf86cd799439011",
        jti: "jti-123",
        iss: issuer,
        aud: audience,
        scope: "mcp:profile:read mcp:jobs:read",
        client_id: "https://chatgpt.example/oauth.json",
        provider: AiConnectorProvider.CHATGPT,
        connection_id: "conn-1",
      },
      { signingSecret: testSecret, expiresInSeconds: 300 }
    );

    const verified = await verifyMcpAccessToken(jwt, {
      expectedIssuer: issuer,
      expectedAudience: audience,
      signingSecret: testSecret,
    });
    expect(verified.sub).toBe("507f1f77bcf86cd799439011");
    expect(verified.provider).toBe(AiConnectorProvider.CHATGPT);
    expect(verified.aud).toBe(audience);

    // Wrong audience must fail
    await expect(
      verifyMcpAccessToken(jwt, {
        expectedIssuer: issuer,
        expectedAudience: "https://workpulse.example.com/api/other",
        signingSecret: testSecret,
      })
    ).rejects.toThrow();

    // Wrong issuer must fail
    await expect(
      verifyMcpAccessToken(jwt, {
        expectedIssuer: "https://evil.example.com",
        expectedAudience: audience,
        signingSecret: testSecret,
      })
    ).rejects.toThrow();

    // Wrong signing secret must fail
    await expect(
      verifyMcpAccessToken(jwt, {
        expectedIssuer: issuer,
        expectedAudience: audience,
        signingSecret: "another-secret-with-at-least-32-characters-long",
      })
    ).rejects.toThrow();
  });

  it("prevents untrusted clients from spoofing ChatGPT or Claude provider identity", () => {
    process.env.MCP_CHATGPT_CIMD_HOSTS = "chatgpt.com";
    process.env.MCP_CLAUDE_CIMD_HOSTS = "claude.ai";
    process.env.MCP_CHATGPT_CLIENT_ID = "static-chatgpt-id";

    // Untrusted CIMD host defaults to CUSTOM_MCP
    expect(
      resolveVerifiedProvider({
        registrationType: OAuthRegistrationType.CIMD,
        clientId: "https://attacker.example/chatgpt.json",
        redirectUris: ["https://attacker.example/callback"],
      })
    ).toBe(AiConnectorProvider.CUSTOM_MCP);

    // Verified CIMD host maps to CHATGPT
    expect(
      resolveVerifiedProvider({
        registrationType: OAuthRegistrationType.CIMD,
        clientId: "https://chatgpt.com/oauth/client.json",
        redirectUris: ["https://chatgpt.com/connector/oauth"],
      })
    ).toBe(AiConnectorProvider.CHATGPT);

    // DCR client with untrusted redirect URI defaults to CUSTOM_MCP
    expect(
      resolveVerifiedProvider({
        registrationType: OAuthRegistrationType.DCR,
        clientId: "dcr-123",
        redirectUris: ["https://evil.example/callback"],
      })
    ).toBe(AiConnectorProvider.CUSTOM_MCP);

    // DCR client cannot claim Claude identity solely via redirect URI hostname
    expect(
      resolveVerifiedProvider({
        registrationType: OAuthRegistrationType.DCR,
        clientId: "dcr-claude-123",
        redirectUris: ["https://claude.ai/api/mcp/auth_callback"],
      })
    ).toBe(AiConnectorProvider.CUSTOM_MCP);

    // Static client ID mismatch defaults to CUSTOM_MCP
    expect(
      resolveVerifiedProvider({
        registrationType: OAuthRegistrationType.STATIC,
        clientId: "unknown-static-id",
        redirectUris: ["https://chatgpt.com/cb"],
      })
    ).toBe(AiConnectorProvider.CUSTOM_MCP);
  });
});
