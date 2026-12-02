import net from "net";
import { describe, it, expect, vi } from "vitest";
import {
  createPinnedLookup,
  fetchAndValidateCimdMetadata,
  isBlockedIpAddress,
  resolveEffectiveCimdTokenAuthMethod,
  validateCimdUrl,
  validateOAuthRedirectUri,
} from "./cimd";

describe("CIMD Metadata Validation & SSRF Protection", () => {
  it("blocks private, loopback, link-local, metadata, and reserved IP addresses", () => {
    expect(isBlockedIpAddress("127.0.0.1")).toBe(true);
    expect(isBlockedIpAddress("10.0.0.1")).toBe(true);
    expect(isBlockedIpAddress("172.16.5.4")).toBe(true);
    expect(isBlockedIpAddress("192.168.1.1")).toBe(true);
    expect(isBlockedIpAddress("169.254.169.254")).toBe(true);
    expect(isBlockedIpAddress("100.64.0.1")).toBe(true);
    expect(isBlockedIpAddress("::1")).toBe(true);
    expect(isBlockedIpAddress("fc00::1")).toBe(true);
    expect(isBlockedIpAddress("fe80::1")).toBe(true);
    expect(isBlockedIpAddress("::ffff:127.0.0.1")).toBe(true);

    expect(isBlockedIpAddress("93.184.216.34")).toBe(false);
    expect(isBlockedIpAddress("2606:4700:4700::1111")).toBe(false);
  });

  it("enforces HTTPS and rejects IP literals, credentials, fragments, and internal hostnames in CIMD URLs", () => {
    expect(() => validateCimdUrl("http://example.com/client.json")).toThrow(/HTTPS/);
    expect(() => validateCimdUrl("https://127.0.0.1/client.json")).toThrow();
    expect(() => validateCimdUrl("https://localhost/client.json")).toThrow();
    expect(() => validateCimdUrl("https://user:pass@example.com/client.json")).toThrow();
    expect(() => validateCimdUrl("https://example.com/client.json#frag")).toThrow();
    expect(validateCimdUrl("https://claude.ai/oauth/cimd.json").hostname).toBe("claude.ai");
  });

  it("blocks DNS rebinding / SSRF when hostname resolves to a private IP", async () => {
    const lookup = vi.fn(async () => [{ address: "169.254.169.254", family: 4 }]);
    const fetchImpl = vi.fn();

    await expect(
      fetchAndValidateCimdMetadata(
        "https://rebind.example.com/client.json",
        "https://rebind.example.com/cb",
        { lookup, fetchImpl }
      )
    ).rejects.toThrow(/blocked private or loopback IP/i);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects oversized CIMD responses (> 64KB) and timeouts", async () => {
    const lookup = vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]);

    // Oversized body (> 64KB)
    const bigFetch = vi.fn(async () => {
      throw new Error("CIMD metadata response exceeds maximum allowed size.");
    });
    await expect(
      fetchAndValidateCimdMetadata(
        "https://client.example.com/cimd.json",
        undefined,
        { lookup, fetchImpl: bigFetch }
      )
    ).rejects.toThrow(/maximum allowed size/i);

    // Timeout
    const timeoutFetch = vi.fn(async () => {
      throw new Error("CIMD metadata fetch timed out.");
    });
    await expect(
      fetchAndValidateCimdMetadata(
        "https://client.example.com/cimd.json",
        undefined,
        { lookup, fetchImpl: timeoutFetch }
      )
    ).rejects.toThrow(/timed out/i);
  });

  it("validates matching client_id, redirect_uris, and requested redirect_uri with pinned IP", async () => {
    const lookup = vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]);
    const validUrl = "https://client.example.com/oauth/cimd.json";

    const okFetch = vi.fn(
      async (_url: URL, pinnedIp: { address: string; family: number }) => {
        expect(pinnedIp.address).toBe("93.184.216.34");
        return {
          status: 200,
          bodyText: JSON.stringify({
            client_id: validUrl,
            client_name: "Test AI Client",
            redirect_uris: ["https://client.example.com/callback"],
            token_endpoint_auth_method: "none",
          }),
        };
      }
    );

    const doc = await fetchAndValidateCimdMetadata(
      validUrl,
      "https://client.example.com/callback",
      { lookup, fetchImpl: okFetch }
    );
    expect(doc.client_id).toBe(validUrl);
    expect(doc.token_endpoint_auth_method).toBe("none");

    // Unlisted redirect_uri must fail
    await expect(
      fetchAndValidateCimdMetadata(
        validUrl,
        "https://attacker.example.com/callback",
        { lookup, fetchImpl: okFetch }
      )
    ).rejects.toThrow(/not permitted/i);

    // Mismatched client_id inside JSON must fail
    const mismatchFetch = vi.fn(async () => ({
      status: 200,
      bodyText: JSON.stringify({
        client_id: "https://other.example.com/cimd.json",
        redirect_uris: ["https://client.example.com/callback"],
      }),
    }));
    await expect(
      fetchAndValidateCimdMetadata(validUrl, undefined, {
        lookup,
        fetchImpl: mismatchFetch,
      })
    ).rejects.toThrow(/does not match/i);

    expect(validateOAuthRedirectUri("https://claude.ai/api/mcp/auth_callback")).toBe(true);
    expect(validateOAuthRedirectUri("http://127.0.0.1:4321/callback")).toBe(true);
    expect(validateOAuthRedirectUri("http://evil.example.com/callback")).toBe(false);
  });

  it("supports both opts.all=true and single-address lookup callbacks without ERR_INVALID_IP_ADDRESS", async () => {
    const pinned = { address: "160.79.104.10", family: 4 };
    const lookup = createPinnedLookup(pinned);

    // 1. Direct verification of opts.all === true (Node.js 20+ lookupAndConnectMultiple)
    await new Promise<void>((resolve, reject) => {
      lookup("claude.ai", { all: true }, (err, addresses, family) => {
        try {
          expect(err).toBeNull();
          expect(addresses).toEqual([{ address: "160.79.104.10", family: 4 }]);
          expect(family).toBeUndefined();
          resolve();
        } catch (e) {
          reject(e);
        }
      });
    });

    // 2. Direct verification of single-address mode (opts.all falsy)
    await new Promise<void>((resolve, reject) => {
      lookup("claude.ai", {}, (err, address, family) => {
        try {
          expect(err).toBeNull();
          expect(address).toBe("160.79.104.10");
          expect(family).toBe(4);
          resolve();
        } catch (e) {
          reject(e);
        }
      });
    });

    // 3. Reproduce original ERR_INVALID_IP_ADDRESS bug vs fixed lookup on real net.Socket with all:true
    const server = net.createServer((socket) => {
      socket.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addressInfo = server.address() as net.AddressInfo;

    try {
      // Legacy buggy lookup ignoring opts.all triggers ERR_INVALID_IP_ADDRESS
      const legacyError = await new Promise<Error & { code?: string }>((resolve) => {
        const sock = net.connect({
          host: "claude.ai",
          port: addressInfo.port,
          autoSelectFamily: true,
          lookup: ((_h: string, _opts: unknown, cb: (e: null, a: string, f: number) => void) => {
            cb(null, "127.0.0.1", 4);
          }) as never,
        });
        sock.on("error", (err) => resolve(err as Error & { code?: string }));
      });
      expect(legacyError.code).toBe("ERR_INVALID_IP_ADDRESS");

      // Fixed createPinnedLookup connects cleanly to the pinned IP
      const pinnedLookup = createPinnedLookup({ address: "127.0.0.1", family: 4 });
      await new Promise<void>((resolve, reject) => {
        const sock = net.connect({
          host: "claude.ai",
          port: addressInfo.port,
          autoSelectFamily: true,
          lookup: pinnedLookup as never,
        });
        sock.on("connect", () => {
          expect(sock.remoteAddress).toBe("127.0.0.1");
          sock.destroy();
          resolve();
        });
        sock.on("error", reject);
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("validates ChatGPT CIMD metadata with private_key_jwt + none fallback and rejects unsupported auth/jwks_uri", async () => {
    const lookup = vi.fn(async () => [{ address: "104.18.32.47", family: 4 }]);
    const chatgptClientId = "https://chatgpt.com/oauth/client.json";
    const chatgptRedirect = "https://chatgpt.com/connector_platform_oauth_redirect";

    const chatgptDoc = {
      client_id: chatgptClientId,
      client_uri: "https://chatgpt.com/",
      redirect_uris: [chatgptRedirect],
      token_endpoint_auth_method: "private_key_jwt",
      token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
      grant_types: [
        "authorization_code",
        "refresh_token",
        "urn:ietf:params:oauth:grant-type:jwt-bearer",
      ],
      response_types: ["code"],
      client_name: "ChatGPT",
      logo_uri: "https://persistent.oaistatic.com/sonic/misc/openai-logo.png",
      token_endpoint_auth_signing_alg: "RS256",
      jwks_uri: "https://chatgpt.com/oauth/jwks.json",
    };

    const okFetch = vi.fn(async () => ({
      status: 200,
      bodyText: JSON.stringify(chatgptDoc),
    }));

    const parsed = await fetchAndValidateCimdMetadata(
      chatgptClientId,
      chatgptRedirect,
      { lookup, fetchImpl: okFetch }
    );
    expect(parsed.client_id).toBe(chatgptClientId);
    expect(parsed.redirect_uris).toEqual([chatgptRedirect]);
    expect(resolveEffectiveCimdTokenAuthMethod(parsed)).toBe("none");
    expect(validateOAuthRedirectUri(chatgptRedirect)).toBe(true);

    // Reject mismatched redirect_uri for ChatGPT
    await expect(
      fetchAndValidateCimdMetadata(
        chatgptClientId,
        "https://attacker.example.com/callback",
        { lookup, fetchImpl: okFetch }
      )
    ).rejects.toThrow(/not permitted/i);

    // Reject private_key_jwt when "none" is NOT in token_endpoint_auth_methods_supported
    const strictPrivateKeyFetch = vi.fn(async () => ({
      status: 200,
      bodyText: JSON.stringify({
        ...chatgptDoc,
        token_endpoint_auth_methods_supported: ["private_key_jwt"],
      }),
    }));
    await expect(
      fetchAndValidateCimdMetadata(chatgptClientId, chatgptRedirect, {
        lookup,
        fetchImpl: strictPrivateKeyFetch,
      })
    ).rejects.toThrow(/requires private_key_jwt/i);

    // Reject unsupported auth method
    const unsupportedAuthFetch = vi.fn(async () => ({
      status: 200,
      bodyText: JSON.stringify({
        ...chatgptDoc,
        token_endpoint_auth_method: "client_secret_jwt",
      }),
    }));
    await expect(
      fetchAndValidateCimdMetadata(chatgptClientId, chatgptRedirect, {
        lookup,
        fetchImpl: unsupportedAuthFetch,
      })
    ).rejects.toThrow(/schema validation/i);

    // Reject internal/non-HTTPS jwks_uri
    const badJwksFetch = vi.fn(async () => ({
      status: 200,
      bodyText: JSON.stringify({
        ...chatgptDoc,
        jwks_uri: "http://127.0.0.1/jwks.json",
      }),
    }));
    await expect(
      fetchAndValidateCimdMetadata(chatgptClientId, chatgptRedirect, {
        lookup,
        fetchImpl: badJwksFetch,
      })
    ).rejects.toThrow(/HTTPS/i);
  });
});
