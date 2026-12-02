/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { AiConnectorProvider, ConnectorConnectionStatus } from "@prisma/client";
import {
  getMyConnectorStatusesAction,
  revokeConnectorAction,
} from "./connectors";
import {
  AI_CONNECTOR_REGISTRY,
  inspectMcpEndpointReachability,
  MCP_READ_ONLY_TOOLS,
} from "@/lib/connectors/registry";
import { verifyUserForAction } from "@/lib/session";
import { prisma } from "@/lib/prisma";
import { handleRouteProtection } from "@/proxy";

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  auth: vi.fn((fn) => fn),
}));

vi.mock("@/lib/session", () => ({
  verifyUserForAction: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    aiConnectorConnection: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      updateMany: vi.fn(),
    },
    oAuthToken: {
      findMany: vi.fn(),
      updateMany: vi.fn(),
    },
  },
}));

describe("Phase 4: /connectors Actions, Lifecycle & Route Protection", () => {
  const freelancerId = "507f1f77bcf86cd799439011";
  const otherUserId = "507f1f77bcf86cd799439099";
  const connChatGptId = "507f1f77bcf86cd799439021";
  const connClaudeId = "507f1f77bcf86cd799439022";
  const connCustomId = "507f1f77bcf86cd799439023";

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.MCP_ISSUER_URL = "https://workpulse.example.com";
    process.env.MCP_RESOURCE_URI = "https://workpulse.example.com/api/mcp";

    (verifyUserForAction as any).mockResolvedValue({
      success: true,
      user: { id: freelancerId, role: "FREELANCER", roleSelected: true },
    });
  });

  it("redirects unauthenticated visitors on /connectors to /login?redirectTo=%2Fconnectors", () => {
    const response = handleRouteProtection({
      nextUrl: {
        pathname: "/connectors",
        search: "",
        origin: "https://workpulse.example.com",
      },
      auth: null,
    });
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "https://workpulse.example.com/login?redirectTo=%2Fconnectors"
    );
  });

  it("rejects non-freelancers and handles empty connector state cleanly", async () => {
    (verifyUserForAction as any).mockResolvedValueOnce({
      success: false,
      error: "Only freelancer accounts can manage AI connectors.",
    });
    const denied = await getMyConnectorStatusesAction();
    expect(denied.success).toBe(false);

    (prisma.aiConnectorConnection.findMany as any).mockResolvedValue([]);
    (prisma.oAuthToken.findMany as any).mockResolvedValue([]);
    const emptyRes = await getMyConnectorStatusesAction();
    expect(emptyRes.success).toBe(true);
    expect(emptyRes.connections).toEqual([]);
    expect(emptyRes.mcpEndpoint).toBe("https://workpulse.example.com/api/mcp");
  });

  it("returns independent ACTIVE, REVOKED, and EXPIRED provider statuses without leaking secrets or userIds", async () => {
    const now = new Date();
    (prisma.aiConnectorConnection.findMany as any).mockResolvedValue([
      {
        id: connChatGptId,
        providerId: AiConnectorProvider.CHATGPT,
        status: ConnectorConnectionStatus.ACTIVE,
        grantedScopes: ["mcp:profile:read", "mcp:jobs:read"],
        lastAuthorizedAt: now,
        lastUsedAt: now,
        revokedAt: null,
      },
      {
        id: connClaudeId,
        providerId: AiConnectorProvider.CLAUDE,
        status: ConnectorConnectionStatus.ACTIVE, // No valid refresh token -> EXPIRED
        grantedScopes: ["mcp:jobs:read"],
        lastAuthorizedAt: now,
        lastUsedAt: null,
        revokedAt: null,
      },
      {
        id: connCustomId,
        providerId: AiConnectorProvider.CUSTOM_MCP,
        status: ConnectorConnectionStatus.REVOKED,
        grantedScopes: ["mcp:profile:read"],
        lastAuthorizedAt: now,
        lastUsedAt: null,
        revokedAt: now,
      },
    ]);
    (prisma.oAuthToken.findMany as any).mockResolvedValue([
      { connectionId: connChatGptId },
    ]);

    const res = await getMyConnectorStatusesAction();
    expect(res.success).toBe(true);
    expect(res.connections).toHaveLength(3);
    expect(res.connections![0].status).toBe(ConnectorConnectionStatus.ACTIVE);
    expect(res.connections![1].status).toBe(ConnectorConnectionStatus.EXPIRED);
    expect(res.connections![2].status).toBe(ConnectorConnectionStatus.REVOKED);

    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain(freelancerId);
    expect(serialized).not.toContain("refreshToken");
    expect(serialized).not.toContain("accessToken");
  });

  it("revokes only the targeted connection and prevents cross-user revocation or invalid IDs", async () => {
    const invalidRes = await revokeConnectorAction("bad-id");
    expect(invalidRes.success).toBe(false);

    // Cross-user attempt rejected
    (prisma.aiConnectorConnection.findUnique as any).mockResolvedValueOnce({
      id: connChatGptId,
      userId: otherUserId,
      status: ConnectorConnectionStatus.ACTIVE,
    });
    const crossUserRes = await revokeConnectorAction(connChatGptId);
    expect(crossUserRes.success).toBe(false);
    expect(prisma.oAuthToken.updateMany).not.toHaveBeenCalled();

    // Valid owner revocation
    (prisma.aiConnectorConnection.findUnique as any).mockResolvedValueOnce({
      id: connChatGptId,
      userId: freelancerId,
      status: ConnectorConnectionStatus.ACTIVE,
    });
    (prisma.oAuthToken.updateMany as any).mockResolvedValue({ count: 1 });
    (prisma.aiConnectorConnection.updateMany as any).mockResolvedValue({ count: 1 });

    const okRes = await revokeConnectorAction(connChatGptId);
    expect(okRes.success).toBe(true);
    expect(prisma.oAuthToken.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { connectionId: connChatGptId, revokedAt: null },
      })
    );
    expect(prisma.aiConnectorConnection.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: connChatGptId, userId: freelancerId },
        data: expect.objectContaining({
          status: ConnectorConnectionStatus.REVOKED,
          activeKey: `revoked:${connChatGptId}`,
        }),
      })
    );
  });

  it("handles database errors gracefully without crashing", async () => {
    (prisma.aiConnectorConnection.findMany as any).mockRejectedValueOnce(
      new Error("DB down")
    );
    const res = await getMyConnectorStatusesAction();
    expect(res.success).toBe(false);
    expect(res.error).toContain("Failed to load");
  });

  it("detects localhost, private, and non-HTTPS MCP endpoints vs public HTTPS", () => {
    expect(
      inspectMcpEndpointReachability("http://localhost:3000/api/mcp")
    ).toMatchObject({ isPublicHttps: false, isLocalOrPrivate: true });
    expect(
      inspectMcpEndpointReachability("https://127.0.0.1:3000/api/mcp")
    ).toMatchObject({ isPublicHttps: false, isLocalOrPrivate: true });
    expect(
      inspectMcpEndpointReachability("https://192.168.1.50/api/mcp")
    ).toMatchObject({ isPublicHttps: false, isLocalOrPrivate: true });
    expect(
      inspectMcpEndpointReachability("http://workpulse.example.com/api/mcp")
    ).toMatchObject({ isPublicHttps: false, isHttps: false, isLocalOrPrivate: false });
    expect(
      inspectMcpEndpointReachability("/api/mcp")
    ).toMatchObject({ isPublicHttps: false, isLocalOrPrivate: true });
    expect(
      inspectMcpEndpointReachability("https://workpulse.example.com/api/mcp")
    ).toEqual({ isHttps: true, isLocalOrPrivate: false, isPublicHttps: true });
  });

  it("exposes supported external destinations and all eight canonical read-only tools", () => {
    expect(AI_CONNECTOR_REGISTRY[AiConnectorProvider.CHATGPT].externalSetupUrl).toBe(
      "https://chatgpt.com/settings/plugins"
    );
    expect(AI_CONNECTOR_REGISTRY[AiConnectorProvider.CLAUDE].externalSetupUrl).toBe(
      "https://claude.ai/settings/connectors"
    );
    expect(MCP_READ_ONLY_TOOLS).toEqual([
      "get_my_profile",
      "search_available_jobs",
      "get_job_recommendations",
      "analyze_job_match",
      "get_bid_strategy",
      "get_proposal_suggestions",
      "get_my_application_stats",
      "get_market_insights",
    ]);
  });
});
