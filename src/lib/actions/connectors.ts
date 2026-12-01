"use server";

import { revalidatePath } from "next/cache";
import { AiConnectorProvider, ConnectorConnectionStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { verifyUserForAction } from "@/lib/session";
import { getMcpIssuerUrl, getMcpResourceUri } from "@/lib/oauth/config";

const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;

export interface ConnectorConnectionDto {
  id: string;
  providerId: AiConnectorProvider;
  status: ConnectorConnectionStatus;
  grantedScopes: string[];
  lastAuthorizedAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface ConnectorHubStateResult {
  success: boolean;
  mcpEndpoint?: string;
  protectedResourceMetadataUrl?: string;
  authServerMetadataUrl?: string;
  connections?: ConnectorConnectionDto[];
  error?: string;
}

/**
 * Loads the authenticated freelancer's AI connector statuses without exposing
 * internal user IDs, OAuth client secrets, or raw access/refresh tokens.
 */
export async function getMyConnectorStatusesAction(): Promise<ConnectorHubStateResult> {
  const authRes = await verifyUserForAction(
    "FREELANCER",
    "Only freelancer accounts can manage AI connectors.",
    { requireEmailVerified: false }
  );
  if (!authRes.success) {
    return { success: false, error: authRes.error };
  }

  const user = authRes.user;
  const issuer = getMcpIssuerUrl();
  const mcpEndpoint = getMcpResourceUri();

  try {
    const now = new Date();
    const [connections, activeTokens] = await Promise.all([
      prisma.aiConnectorConnection.findMany({
        where: { userId: user.id },
        orderBy: { lastAuthorizedAt: "desc" },
        select: {
          id: true,
          providerId: true,
          status: true,
          grantedScopes: true,
          lastAuthorizedAt: true,
          lastUsedAt: true,
          revokedAt: true,
        },
      }),
      prisma.oAuthToken.findMany({
        where: {
          userId: user.id,
          revokedAt: null,
          refreshExpiresAt: { gt: now },
        },
        select: { connectionId: true },
      }),
    ]);

    const connectionsWithValidToken = new Set(
      activeTokens.map((t) => t.connectionId)
    );

    const mapped: ConnectorConnectionDto[] = connections.map((c) => {
      const effectiveStatus =
        c.status === ConnectorConnectionStatus.ACTIVE &&
        !connectionsWithValidToken.has(c.id)
          ? ConnectorConnectionStatus.EXPIRED
          : c.status;

      return {
        id: c.id,
        providerId: c.providerId,
        status: effectiveStatus,
        grantedScopes: c.grantedScopes,
        lastAuthorizedAt: c.lastAuthorizedAt.toISOString(),
        lastUsedAt: c.lastUsedAt ? c.lastUsedAt.toISOString() : null,
        revokedAt: c.revokedAt ? c.revokedAt.toISOString() : null,
      };
    });

    return {
      success: true,
      mcpEndpoint,
      protectedResourceMetadataUrl: `${issuer}/.well-known/oauth-protected-resource`,
      authServerMetadataUrl: `${issuer}/.well-known/oauth-authorization-server`,
      connections: mapped,
    };
  } catch (error) {
    console.error(
      "[WorkPulse Connector Status Error]:",
      error instanceof Error ? error.message : "Database error"
    );
    return {
      success: false,
      error: "Failed to load AI connector statuses.",
    };
  }
}

/**
 * Revokes an individual AI connector connection and all of its OAuth tokens
 * without affecting other providers or the freelancer's WorkPulse session.
 */
export async function revokeConnectorAction(connectionId: string): Promise<{
  success: boolean;
  error?: string;
}> {
  if (!connectionId || !OBJECT_ID_REGEX.test(connectionId)) {
    return { success: false, error: "Invalid connector connection ID." };
  }

  const authRes = await verifyUserForAction(
    "FREELANCER",
    "Only freelancer accounts can disconnect AI connectors.",
    { requireEmailVerified: false }
  );
  if (!authRes.success) {
    return { success: false, error: authRes.error };
  }

  const user = authRes.user;

  try {
    const existing = await prisma.aiConnectorConnection.findUnique({
      where: { id: connectionId },
      select: { id: true, userId: true, status: true },
    });

    if (!existing || existing.userId !== user.id) {
      return { success: false, error: "Connector connection not found." };
    }

    const now = new Date();
    await prisma.oAuthToken.updateMany({
      where: { connectionId: existing.id, revokedAt: null },
      data: { revokedAt: now },
    });

    await prisma.aiConnectorConnection.updateMany({
      where: { id: existing.id, userId: user.id },
      data: {
        status: ConnectorConnectionStatus.REVOKED,
        activeKey: `revoked:${existing.id}`,
        revokedAt: now,
      },
    });

    revalidatePath("/connectors");
    return { success: true };
  } catch (error) {
    console.error(
      "[WorkPulse Revoke Connector Error]:",
      error instanceof Error ? error.message : "Database error"
    );
    return {
      success: false,
      error: "Failed to disconnect AI provider. Please try again.",
    };
  }
}
