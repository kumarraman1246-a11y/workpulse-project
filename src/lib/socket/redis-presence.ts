import crypto from "crypto";
import type Redis from "ioredis";

export interface PresenceStore {
  addSocket(userId: string, socketId: string): Promise<boolean>;
  removeSocket(userId: string, socketId: string): Promise<boolean>;
  getOnlineUserIds(): Promise<string[]>;
}

/**
 * Single-instance in-memory presence store (fallback for local dev / unit tests).
 */
export class InMemoryPresenceStore implements PresenceStore {
  private readonly userSocketsMap = new Map<string, Set<string>>();

  async addSocket(userId: string, socketId: string): Promise<boolean> {
    const existing = this.userSocketsMap.get(userId);
    const isFirst = !existing || existing.size === 0;
    if (!existing) {
      this.userSocketsMap.set(userId, new Set([socketId]));
    } else {
      existing.add(socketId);
    }
    return isFirst;
  }

  async removeSocket(userId: string, socketId: string): Promise<boolean> {
    const existing = this.userSocketsMap.get(userId);
    if (!existing) return false;
    existing.delete(socketId);
    if (existing.size === 0) {
      this.userSocketsMap.delete(userId);
      return true;
    }
    return false;
  }

  async getOnlineUserIds(): Promise<string[]> {
    return Array.from(this.userSocketsMap.entries())
      .filter(([, sockets]) => sockets.size > 0)
      .map(([uid]) => uid);
  }
}

const ONLINE_USERS_KEY = "workpulse:presence:online_users";
const USER_SOCKETS_PREFIX = "workpulse:presence:user:";
const PRESENCE_TTL_SECONDS = 3600;

/**
 * Redis-backed distributed presence store for multi-instance Socket.IO deployments
 * (e.g., Vercel Fluid Compute containers).
 */
export class RedisPresenceStore implements PresenceStore {
  constructor(private readonly redis: Redis) {}

  private userKey(userId: string): string {
    return `${USER_SOCKETS_PREFIX}${userId}`;
  }

  async addSocket(userId: string, socketId: string): Promise<boolean> {
    const key = this.userKey(userId);
    const beforeCount = await this.redis.scard(key);
    await this.redis
      .multi()
      .sadd(key, socketId)
      .expire(key, PRESENCE_TTL_SECONDS)
      .sadd(ONLINE_USERS_KEY, userId)
      .exec();
    return beforeCount === 0;
  }

  async removeSocket(userId: string, socketId: string): Promise<boolean> {
    const key = this.userKey(userId);
    await this.redis.srem(key, socketId);
    const remaining = await this.redis.scard(key);
    if (remaining === 0) {
      await this.redis.multi().del(key).srem(ONLINE_USERS_KEY, userId).exec();
      return true;
    }
    return false;
  }

  async getOnlineUserIds(): Promise<string[]> {
    const candidates = await this.redis.smembers(ONLINE_USERS_KEY);
    if (candidates.length === 0) return [];

    const pipeline = this.redis.pipeline();
    for (const uid of candidates) {
      pipeline.scard(this.userKey(uid));
    }
    const counts = await pipeline.exec();
    const active: string[] = [];
    const stale: string[] = [];

    candidates.forEach((uid, idx) => {
      const count = counts?.[idx]?.[1];
      if (typeof count === "number" && count > 0) {
        active.push(uid);
      } else {
        stale.push(uid);
      }
    });

    if (stale.length > 0) {
      await this.redis.srem(ONLINE_USERS_KEY, ...stale);
    }

    return active;
  }
}

/**
 * Timing-safe secret verification for internal /api/socket/broadcast requests.
 * Rejects missing, non-string, or mismatched secrets.
 */
export function verifyBroadcastSecret(
  presentedSecret: unknown,
  expectedSecret: string
): boolean {
  if (typeof presentedSecret !== "string" || presentedSecret.length === 0) {
    return false;
  }
  if (!expectedSecret || expectedSecret.length === 0) {
    return false;
  }
  const a = Buffer.from(presentedSecret, "utf8");
  const b = Buffer.from(expectedSecret, "utf8");
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}
