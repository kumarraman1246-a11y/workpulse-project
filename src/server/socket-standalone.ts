import http from "http";
import { Server } from "socket.io";
import Redis from "ioredis";
import { createAdapter } from "@socket.io/redis-adapter";
import { setupSocketHandlers } from "./socket-handler";
import {
  RedisPresenceStore,
  verifyBroadcastSecret,
  type PresenceStore,
} from "../lib/socket/redis-presence";
import {
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData,
} from "../lib/socket/types";

// Support both Render's standard PORT and custom SOCKET_SERVER_PORT
const PORT = parseInt(
  process.env.PORT || process.env.SOCKET_SERVER_PORT || "3001",
  10
);
const ALLOWED_ORIGIN = process.env.SOCKET_ALLOWED_ORIGIN || "http://localhost:3000";

const rawOrigins = ALLOWED_ORIGIN.includes(",")
  ? ALLOWED_ORIGIN.split(",").map((s) => s.trim())
  : [ALLOWED_ORIGIN, "http://127.0.0.1:3000", "http://localhost:3000"];

const origins = [
  ...new Set([
    ...rawOrigins,
    "https://workplace-next-js.vercel.app",
    "https://workplace-next-js.onrender.com",
    "http://localhost:3000",
    "http://127.0.0.1:3000",
  ]),
];

const VALID_SECRET =
  process.env.SOCKET_BROADCAST_SECRET ||
  process.env.AUTH_SECRET ||
  process.env.NEXTAUTH_SECRET ||
  (process.env.NODE_ENV !== "production"
    ? "workpulse-marketplace-local-development-secret-key-32chars"
    : "");

let ioInstance: Server<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData
>;

const server = http.createServer((req, res) => {
  // CORS headers for incoming HTTP requests & preflights
  const origin = req.headers.origin as string | undefined;
  if (origin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
  } else {
    res.setHeader("Access-Control-Allow-Origin", "*");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const reqPath = (req.url || "/").split("?")[0].replace(/\/+$/, "") || "/";

  // Health check endpoint for Render/uptime monitoring
  if (reqPath === "/health" || reqPath === "/") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        status: "ok",
        service: "workpulse-socket-server",
        timestamp: new Date().toISOString(),
        port: PORT,
      })
    );
    return;
  }

  // HTTP broadcast endpoint: allows Next.js Server Actions to bridge into real-time WebSockets
  if (req.method === "POST" && reqPath === "/api/socket/broadcast") {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      // Safeguard against oversized requests
      if (body.length > 500000) {
        req.destroy();
      }
    });

    req.on("end", () => {
      try {
        const payload = JSON.parse(body);
        const { conversationId, message, counterpartyId, secret, contractId, milestoneId, status, notification } = payload;

        // Require a valid, non-empty internal broadcast secret
        if (!verifyBroadcastSecret(secret, VALID_SECRET)) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: false, error: "Unauthorized" }));
          return;
        }

        // Real-Time In-App Notification Broadcast
        if (notification && notification.userId && ioInstance) {
          ioInstance.to(`user:${notification.userId}`).emit("notification:new", notification);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: true, notificationId: notification.id }));
          return;
        }

        // Real-Time Contract & Milestone Event Broadcast
        if (contractId && ioInstance) {
          const roomName = `contract:${contractId}`;
          ioInstance.to(roomName).emit("contract:updated", {
            contractId,
            milestoneId,
            status,
          });
          if (counterpartyId) {
            ioInstance.to(`user:${counterpartyId}`).emit("contract:updated", {
              contractId,
              milestoneId,
              status,
            });
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: true, contractId, milestoneId, status }));
          return;
        }

        if (conversationId && message && ioInstance) {
          const roomName = `conversation:${conversationId}`;
          // 1. Broadcast to everyone in the conversation room
          ioInstance.to(roomName).emit("message:new", message);

          // 2. Also broadcast directly to counterparty user room (ensures real-time arrival even if conversation room join lagged)
          if (counterpartyId) {
            ioInstance.to(`user:${counterpartyId}`).emit("message:new", message);
            ioInstance.to(`user:${counterpartyId}`).emit("conversation:updated", {
              conversationId,
              lastMessageSnippet: message.content ? message.content.slice(0, 80) : "",
              lastMessageAt: message.createdAt || new Date().toISOString(),
              senderId: message.senderId,
            });
          }

          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: true, conversationId, messageId: message.id }));
          return;
        }

        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: false, error: "Missing conversationId or message" }));
      } catch (err) {
        console.error("[WorkPulse Socket Broadcast Webhook Error]:", err);
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: false, error: "Malformed JSON payload" }));
      }
    });
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Not Found" }));
});

const io = new Server<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData
>(server, {
  cors: {
    origin: (origin, callback) => {
      // Allow requests with no origin (curl, server-to-server, mobile)
      if (!origin) {
        return callback(null, true);
      }

      // Check explicit origin whitelist or Vercel / Render wildcard subdomains
      const isAllowed =
        origins.includes(origin) ||
        origins.includes("*") ||
        origin.endsWith(".vercel.app") ||
        origin.includes("localhost") ||
        origin.includes("127.0.0.1") ||
        origin.includes("onrender.com");

      if (isAllowed) {
        return callback(null, true);
      }

      console.warn(`[WorkPulse Socket.IO CORS Blocked]: Origin ${origin} not in whitelist`);
      callback(new Error(`Not allowed by CORS: ${origin}`));
    },
    credentials: true,
    methods: ["GET", "POST"],
  },
  pingTimeout: 20000,
  pingInterval: 25000,
});

ioInstance = io;

const redisUrl =
  process.env.REDIS_URL?.trim() || process.env.UPSTASH_REDIS_URL?.trim();

let pubClient: Redis | null = null;
let subClient: Redis | null = null;
let presenceStore: PresenceStore | undefined;

if (redisUrl) {
  pubClient = new Redis(redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  });
  subClient = pubClient.duplicate();
  pubClient.on("error", (err) => {
    console.error("[WorkPulse Socket Redis Pub Error]:", err.message);
  });
  subClient.on("error", (err) => {
    console.error("[WorkPulse Socket Redis Sub Error]:", err.message);
  });
  io.adapter(createAdapter(pubClient, subClient));
  presenceStore = new RedisPresenceStore(pubClient);
  console.log("[WorkPulse Socket.IO] Redis adapter & distributed presence enabled.");
} else {
  console.log("[WorkPulse Socket.IO] Single-instance mode (REDIS_URL not set).");
}

setupSocketHandlers(io, { presenceStore });

server.listen(PORT, () => {
  console.log(`[WorkPulse Socket.IO] Real-Time Messaging Server running on port ${PORT}`);
  console.log(`[WorkPulse Socket.IO] Whitelisted Origins: ${origins.join(", ")}`);
});

// Graceful shutdown
const shutdown = () => {
  console.log("[WorkPulse Socket.IO] Shutting down WebSocket server...");
  io.close(() => {
    Promise.allSettled([
      pubClient ? pubClient.quit() : Promise.resolve(),
      subClient ? subClient.quit() : Promise.resolve(),
    ]).finally(() => {
      server.close(() => {
        console.log("[WorkPulse Socket.IO] Server closed cleanly.");
        process.exit(0);
      });
    });
  });
};

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

export { server, io };
