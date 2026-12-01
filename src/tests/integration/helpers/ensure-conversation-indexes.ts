import fs from "fs";
import os from "os";
import path from "path";
import type { PrismaClient } from "@prisma/client";

const LOCK_FILE = path.join(
  os.tmpdir(),
  "workpulse-conversation-index-setup.lock"
);
const LOCK_TIMEOUT_MS = 15_000;
const STALE_LOCK_MS = 30_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withCrossProcessLock<T>(fn: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;

  while (true) {
    try {
      const fd = fs.openSync(LOCK_FILE, "wx");
      fs.writeFileSync(fd, `${process.pid}:${Date.now()}`, "utf8");
      fs.closeSync(fd);
      break;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") {
        throw err;
      }

      try {
        const stat = fs.statSync(LOCK_FILE);
        if (Date.now() - stat.mtimeMs > STALE_LOCK_MS) {
          fs.unlinkSync(LOCK_FILE);
          continue;
        }
      } catch {
        // Lock was released between openSync and statSync
        continue;
      }

      if (Date.now() >= deadline) {
        throw new Error(
          "Timed out waiting for cross-process conversation index lock."
        );
      }
      await sleep(50);
    }
  }

  try {
    return await fn();
  } finally {
    try {
      fs.unlinkSync(LOCK_FILE);
    } catch {
      // Ignore if already removed
    }
  }
}

function isIndexConflictError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return (
    /IndexOptionsConflict|IndexKeySpecsConflict|already exists with different options/i.test(
      message
    ) || /\bcode:\s*(85|86)\b/.test(message)
  );
}

async function createPartialContractIndex(prisma: PrismaClient): Promise<void> {
  await prisma.$runCommandRaw({
    createIndexes: "conversations",
    indexes: [
      {
        key: { contractId: 1 },
        name: "conversations_contractId_key",
        unique: true,
        partialFilterExpression: {
          contractId: { $type: "objectId" },
        },
      },
    ],
  });
}

/**
 * Ensures `conversations_contractId_key` is a partial unique index excluding
 * null/missing `contractId` values so multiple PRE_HIRE conversations can exist.
 *
 * Idempotent and concurrency-safe across Vitest workers:
 * 1. Attempts `createIndexes` first — if the partial unique index already
 *    exists with identical options, MongoDB treats it as a no-op without
 *    dropping anything.
 * 2. Only if MongoDB reports an index options/spec conflict (e.g., a non-partial
 *    index created by `prisma db push`) does it acquire a cross-process lock,
 *    re-check `createIndexes`, and drop + recreate the index.
 */
export async function ensureConversationContractPartialIndex(
  prisma: PrismaClient
): Promise<void> {
  try {
    await createPartialContractIndex(prisma);
    return;
  } catch (err) {
    if (!isIndexConflictError(err)) {
      throw err;
    }
  }

  await withCrossProcessLock(async () => {
    try {
      await createPartialContractIndex(prisma);
      return;
    } catch (err) {
      if (!isIndexConflictError(err)) {
        throw err;
      }
    }

    await prisma.$runCommandRaw({
      dropIndexes: "conversations",
      index: "conversations_contractId_key",
    });
    await createPartialContractIndex(prisma);
  });
}
