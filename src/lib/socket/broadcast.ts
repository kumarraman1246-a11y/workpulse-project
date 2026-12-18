import { ChatMessageDto } from "../actions/message";
import { getSocketServerUrl } from "./client";

const SECRET =
  process.env.SOCKET_BROADCAST_SECRET ||
  process.env.AUTH_SECRET ||
  process.env.NEXTAUTH_SECRET ||
  (process.env.NODE_ENV !== "production"
    ? "workpulse-marketplace-local-development-secret-key-32chars"
    : "");

async function postToSocketBroadcast(
  payload: Record<string, unknown>,
  logOnFailure = false
): Promise<boolean> {
  try {
    const baseUrl =
      process.env.INTERNAL_SOCKET_URL ||
      process.env.SOCKET_SERVER_URL ||
      process.env.NEXT_PUBLIC_SOCKET_URL ||
      (process.env.VERCEL || process.env.NODE_ENV === "production"
        ? "https://workplace-next-js.onrender.com"
        : getSocketServerUrl());

    const cleanBaseUrl = baseUrl.replace(/\/$/, "");
    const endpoint = `${cleanBaseUrl}/api/socket/broadcast`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);

    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ...payload,
        secret: SECRET,
      }),
      signal: controller.signal,
    });

    clearTimeout(timer);
    return res.ok;
  } catch (err) {
    if (logOnFailure) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes("abort")) {
        console.warn("[WorkPulse Socket Broadcast Notice]: Socket server unreachable, falling back to database persistence:", msg);
      }
    }
    return false;
  }
}

/**
 * Dispatches an internal HTTP broadcast to the Socket.IO standalone server.
 * Ensures real-time delivery to connected WebSocket clients even when messages
 * are created or persisted via Next.js Server Actions.
 */
export async function broadcastMessageToSocketServer(
  conversationId: string,
  message: ChatMessageDto,
  counterpartyId?: string
): Promise<boolean> {
  if (!conversationId || !message) {
    return false;
  }

  return postToSocketBroadcast({ conversationId, message, counterpartyId }, true);
}

/**
 * Dispatches an internal HTTP broadcast for contract and milestone lifecycle events.
 * Immediately alerts connected clients across browser tabs and independent devices.
 */
export async function broadcastContractEventToSocketServer(
  contractId: string,
  counterpartyId?: string,
  milestoneId?: string,
  status?: string
): Promise<boolean> {
  if (!contractId) {
    return false;
  }

  return postToSocketBroadcast({ contractId, counterpartyId, milestoneId, status });
}

/**
 * Dispatches a real-time in-app notification to the recipient's active Socket.IO user room.
 */
export async function broadcastNotificationToSocketServer(notification: {
  id: string;
  userId: string;
  type: string;
  title: string;
  message: string;
  link?: string | null;
  read: boolean;
  createdAt: string;
}): Promise<boolean> {
  if (!notification?.userId) {
    return false;
  }

  return postToSocketBroadcast({ notification });
}

