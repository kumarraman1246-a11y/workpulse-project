import { AiConnectorProvider } from "@prisma/client";
import { prisma } from "@/lib/prisma";

/**
 * Strips ASCII control characters and normalizes untrusted user-generated text
 * to prevent prompt-injection formatting tricks and oversized payloads.
 */
export function sanitizeUntrustedText(
  raw: string | null | undefined,
  maxLength: number = 1500
): string {
  if (!raw || typeof raw !== "string") return "";
  const stripped = raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (stripped.length <= maxLength) {
    return stripped;
  }
  return `${stripped.slice(0, maxLength - 3)}...`;
}

export interface UntrustedTextEnvelope {
  untrustedUserContent: true;
  source: string;
  text: string;
}

export function wrapUntrustedContent(
  source: string,
  raw: string | null | undefined,
  maxLength: number = 1500
): UntrustedTextEnvelope {
  return {
    untrustedUserContent: true,
    source,
    text: sanitizeUntrustedText(raw, maxLength),
  };
}

export async function recordMcpAuditLog(params: {
  userId: string;
  connectionId?: string;
  providerId?: AiConnectorProvider;
  toolName: string;
  status: "SUCCESS" | "DENIED" | "ERROR";
  detail?: string;
}): Promise<void> {
  try {
    if (!prisma.mcpAuditLog?.create) return;
    await prisma.mcpAuditLog.create({
      data: {
        userId: params.userId,
        connectionId: params.connectionId ?? null,
        providerId: params.providerId ?? null,
        toolName: params.toolName,
        status: params.status,
        detail: params.detail ? params.detail.slice(0, 200) : null,
      },
    });
  } catch {
    // Non-blocking audit logging
  }
}
