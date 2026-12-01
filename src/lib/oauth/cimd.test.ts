import { describe, it, expect, vi } from "vitest";
import {
  fetchAndValidateCimdMetadata,
  isBlockedIpAddress,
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
});
