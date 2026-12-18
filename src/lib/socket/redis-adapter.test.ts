import http from "http";
import { EventEmitter } from "events";
import { describe, it, expect, afterEach } from "vitest";
import { Server } from "socket.io";
import { io as ioClient } from "socket.io-client";
import { createAdapter } from "@socket.io/redis-adapter";
import {
  InMemoryPresenceStore,
  RedisPresenceStore,
  verifyBroadcastSecret,
} from "./redis-presence";
import { generateSocketToken, verifySocketToken } from "./token";
import { getSocketTransports } from "./client";

/**
 * Lightweight in-memory Redis pub/sub & set double compatible with
 * `@socket.io/redis-adapter` and `RedisPresenceStore`.
 */
function createMockRedisCluster() {
  const kvSets = new Map<string, Set<string>>();
  const channels = new EventEmitter();

  type MockRedisClient = EventEmitter &
    Record<string, unknown> & { duplicate: () => MockRedisClient };

  const makeClient = (): MockRedisClient => {
    const emitter = new EventEmitter() as MockRedisClient;
    const subscribedPatterns = new Set<string>();
    const subscribedChannels = new Set<string>();

    const dispatch = (channel: string, message: string | Buffer) => {
      if (subscribedChannels.has(channel)) {
        emitter.emit("message", channel, message);
        emitter.emit("messageBuffer", Buffer.from(channel), Buffer.isBuffer(message) ? message : Buffer.from(message));
      }
      for (const pattern of subscribedPatterns) {
        const prefix = pattern.replace(/\*$/, "");
        if (channel.startsWith(prefix)) {
          emitter.emit("pmessage", pattern, channel, message);
          emitter.emit(
            "pmessageBuffer",
            Buffer.from(pattern),
            Buffer.from(channel),
            Buffer.isBuffer(message) ? message : Buffer.from(message)
          );
        }
      }
    };

    channels.on("pub", dispatch);

    Object.assign(emitter, {
      duplicate: () => makeClient(),
      subscribe: async (...chans: string[]) => {
        chans.forEach((c) => subscribedChannels.add(c));
        return subscribedChannels.size;
      },
      psubscribe: async (...patterns: string[]) => {
        patterns.forEach((p) => subscribedPatterns.add(p));
        return subscribedPatterns.size;
      },
      unsubscribe: async (...chans: string[]) => {
        chans.forEach((c) => subscribedChannels.delete(c));
        return subscribedChannels.size;
      },
      punsubscribe: async (...patterns: string[]) => {
        patterns.forEach((p) => subscribedPatterns.delete(p));
        return subscribedPatterns.size;
      },
      publish: async (channel: string, message: string | Buffer) => {
        channels.emit("pub", channel, message);
        return 1;
      },
      sadd: async (key: string, ...members: string[]) => {
        if (!kvSets.has(key)) kvSets.set(key, new Set());
        const set = kvSets.get(key)!;
        let added = 0;
        for (const m of members) {
          if (!set.has(m)) {
            set.add(m);
            added++;
          }
        }
        return added;
      },
      srem: async (key: string, ...members: string[]) => {
        const set = kvSets.get(key);
        if (!set) return 0;
        let removed = 0;
        for (const m of members) {
          if (set.delete(m)) removed++;
        }
        return removed;
      },
      scard: async (key: string) => kvSets.get(key)?.size ?? 0,
      smembers: async (key: string) => Array.from(kvSets.get(key) ?? []),
      expire: async () => 1,
      del: async (key: string) => (kvSets.delete(key) ? 1 : 0),
      multi: () => {
        const ops: Array<() => Promise<unknown>> = [];
        const chain: Record<string, unknown> = {
          sadd: (k: string, ...m: string[]) => {
            ops.push(() => (emitter.sadd as (...a: unknown[]) => Promise<unknown>)(k, ...m));
            return chain;
          },
          del: (k: string) => {
            ops.push(() => (emitter.del as (a: string) => Promise<unknown>)(k));
            return chain;
          },
          srem: (k: string, ...m: string[]) => {
            ops.push(() => (emitter.srem as (...a: unknown[]) => Promise<unknown>)(k, ...m));
            return chain;
          },
          expire: () => {
            ops.push(async () => 1);
            return chain;
          },
          exec: async () => {
            const res: Array<[null, unknown]> = [];
            for (const op of ops) res.push([null, await op()]);
            return res;
          },
        };
        return chain;
      },
      pipeline: () => {
        const ops: Array<() => Promise<unknown>> = [];
        const chain: Record<string, unknown> = {
          scard: (k: string) => {
            ops.push(() => (emitter.scard as (a: string) => Promise<unknown>)(k));
            return chain;
          },
          exec: async () => {
            const res: Array<[null, unknown]> = [];
            for (const op of ops) res.push([null, await op()]);
            return res;
          },
        };
        return chain;
      },
      quit: async () => {
        channels.off("pub", dispatch);
        return "OK";
      },
    });

    return emitter;
  };

  return makeClient;
}

describe("Vercel Staging Socket.IO: Redis Adapter, Presence, Broadcast Auth & Reconnect", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it("enforces timing-safe internal broadcast secret verification", () => {
    const expected = "super-secret-broadcast-key-32-chars";
    expect(verifyBroadcastSecret(expected, expected)).toBe(true);
    expect(verifyBroadcastSecret(undefined, expected)).toBe(false);
    expect(verifyBroadcastSecret("", expected)).toBe(false);
    expect(verifyBroadcastSecret("wrong-secret", expected)).toBe(false);
    expect(verifyBroadcastSecret(expected, "")).toBe(false);
  });

  it("selects WebSocket-only transport for Vercel HTTPS and polling+websocket for localhost", () => {
    expect(getSocketTransports("https://workpulse-staging.vercel.app")).toEqual([
      "websocket",
    ]);
    expect(getSocketTransports("http://localhost:3001")).toEqual([
      "websocket",
      "polling",
    ]);
    expect(getSocketTransports("http://127.0.0.1:3001")).toEqual([
      "websocket",
      "polling",
    ]);
  });

  it("tracks distributed multi-instance presence via RedisPresenceStore and InMemoryPresenceStore", async () => {
    const mem = new InMemoryPresenceStore();
    expect(await mem.addSocket("u1", "s1")).toBe(true);
    expect(await mem.addSocket("u1", "s2")).toBe(false);
    expect(await mem.getOnlineUserIds()).toEqual(["u1"]);
    expect(await mem.removeSocket("u1", "s1")).toBe(false);
    expect(await mem.removeSocket("u1", "s2")).toBe(true);
    expect(await mem.getOnlineUserIds()).toEqual([]);

    const makeRedis = createMockRedisCluster();
    const instanceA = new RedisPresenceStore(makeRedis() as never);
    const instanceB = new RedisPresenceStore(makeRedis() as never);

    expect(await instanceA.addSocket("user-1", "sock-a")).toBe(true);
    expect(await instanceB.addSocket("user-1", "sock-b")).toBe(false);
    expect(await instanceB.getOnlineUserIds()).toEqual(["user-1"]);

    expect(await instanceA.removeSocket("user-1", "sock-a")).toBe(false);
    expect(await instanceB.getOnlineUserIds()).toEqual(["user-1"]);
    expect(await instanceB.removeSocket("user-1", "sock-b")).toBe(true);
    expect(await instanceA.getOnlineUserIds()).toEqual([]);
  });

  it("delivers cross-instance Socket.IO messages via @socket.io/redis-adapter and reconnects after server drop", async () => {
    const makeRedis = createMockRedisCluster();
    const pub1 = makeRedis();
    const sub1 = pub1.duplicate();
    const pub2 = makeRedis();
    const sub2 = pub2.duplicate();

    const http1 = http.createServer();
    const http2 = http.createServer();
    const io1 = new Server(http1, { cors: { origin: "*" } });
    const io2 = new Server(http2, { cors: { origin: "*" } });

    io1.adapter(createAdapter(pub1 as never, sub1 as never));
    io2.adapter(createAdapter(pub2 as never, sub2 as never));

    // Enforce Socket.IO token auth on both instances
    for (const srv of [io1, io2]) {
      srv.use((socket, next) => {
        const token = socket.handshake.auth?.token as string | undefined;
        const verified = token ? verifySocketToken(token) : null;
        if (!verified) return next(new Error("UNAUTHORIZED"));
        socket.data.user = { id: verified.userId, role: verified.role };
        next();
      });
      srv.on("connection", (socket) => {
        socket.join(`user:${socket.data.user.id}`);
      });
    }

    await new Promise<void>((r) => http1.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => http2.listen(0, "127.0.0.1", r));
    const port1 = (http1.address() as { port: number }).port;
    const port2 = (http2.address() as { port: number }).port;

    cleanups.push(async () => {
      await new Promise<void>((r) => io1.close(() => r()));
      await new Promise<void>((r) => io2.close(() => r()));
    });

    const recipientToken = generateSocketToken({
      userId: "64a0f1b2c3d4e5f6a7b8c9d1",
      role: "FREELANCER",
      name: "Bob",
    });

    // Unauthenticated client must be rejected
    const badClient = ioClient(`http://127.0.0.1:${port2}`, {
      transports: ["websocket"],
      reconnection: false,
    });
    const authErr = await new Promise<string>((resolve) => {
      badClient.on("connect_error", (err) => resolve(err.message));
    });
    expect(authErr).toContain("UNAUTHORIZED");
    badClient.close();

    // Authenticated client connects to Instance 2 via WebSocket-only transport
    const clientOnInst2 = ioClient(`http://127.0.0.1:${port2}`, {
      auth: { token: recipientToken },
      transports: ["websocket"],
      reconnection: true,
      reconnectionDelay: 50,
    });
    cleanups.push(async () => {
      clientOnInst2.close();
    });

    await new Promise<void>((resolve) => clientOnInst2.on("connect", resolve));

    // Instance 1 emits to user room -> delivered across Redis adapter to client on Instance 2
    const received = new Promise<{ text: string }>((resolve) => {
      clientOnInst2.on("message:new", resolve);
    });
    io1.to("user:64a0f1b2c3d4e5f6a7b8c9d1").emit("message:new", {
      text: "cross-instance-hello",
    });
    expect(await received).toEqual({ text: "cross-instance-hello" });

    // Simulate 300s Vercel maxDuration transport drop -> client auto-reconnects
    const reconnected = new Promise<void>((resolve) => {
      clientOnInst2.on("connect", resolve);
    });
    io2.sockets.sockets.forEach((s) => s.conn.close());
    await reconnected;
    expect(clientOnInst2.connected).toBe(true);
  });
});
