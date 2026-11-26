/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import crypto from "crypto";
import {
  KEY_RECORD_ID,
  PENDING_REPLACEMENT_KEY_ID,
  clearPendingReplacementKey,
  generateAndStoreDeviceKeyPair,
  generateAndStorePendingReplacementKeyPair,
  getExistingDeviceKeyInfo,
  promotePendingReplacementKey,
  signBillingChallenge,
  signWithPendingReplacementKey,
} from "./client-crypto";

function createInMemoryIndexedDb() {
  const stores = new Map<string, Map<string, any>>();

  const ensureStore = (name: string) => {
    if (!stores.has(name)) stores.set(name, new Map());
    return stores.get(name)!;
  };

  const makeRequest = <T>(executor: () => T) => {
    const req: any = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
    };
    queueMicrotask(() => {
      try {
        req.result = executor();
        req.onsuccess?.();
      } catch (err) {
        req.error = err;
        req.onerror?.();
      }
    });
    return req;
  };

  const indexedDB = {
    open: () => {
      const req: any = {
        result: null,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
      };
      const db: any = {
        objectStoreNames: {
          contains: (name: string) => stores.has(name),
        },
        createObjectStore: (name: string) => {
          ensureStore(name);
          return {};
        },
        transaction: (name: string) => {
          const map = ensureStore(name);
          return {
            objectStore: () => ({
              get: (key: string) => makeRequest(() => map.get(key) ?? undefined),
              put: (record: any) =>
                makeRequest(() => {
                  map.set(record.id, record);
                  return record.id;
                }),
              delete: (key: string) =>
                makeRequest(() => {
                  map.delete(key);
                  return undefined;
                }),
            }),
          };
        },
        close: () => {},
      };
      queueMicrotask(() => {
        req.result = db;
        req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };

  return { indexedDB, stores };
}

describe("Client Web Crypto & IndexedDB Key Preservation", () => {
  const originalWindow = (globalThis as any).window;
  let stores: Map<string, Map<string, any>>;

  beforeEach(() => {
    const mockDb = createInMemoryIndexedDb();
    stores = mockDb.stores;
    (globalThis as any).window = {
      indexedDB: mockDb.indexedDB,
      crypto: crypto.webcrypto,
    };
  });

  afterEach(() => {
    (globalThis as any).window = originalWindow;
  });

  it("supports first-time registration and signing with primary_ecdsa_p256", async () => {
    const { publicKeySpkiBase64 } = await generateAndStoreDeviceKeyPair();
    const info = await getExistingDeviceKeyInfo();

    expect(info.available).toBe(true);
    expect(info.hasKey).toBe(true);
    expect(info.publicKeySpkiBase64).toBe(publicKeySpkiBase64);

    const signed = await signBillingChallenge("nonce-1", "BILLING_ACTION", "user-1");
    expect(signed?.publicKeySpkiBase64).toBe(publicKeySpkiBase64);
    expect(signed?.signatureBase64).toBeTruthy();
  });

  it("preserves primary_ecdsa_p256 when replacement fails (incorrect OTP / failed server response) and cleans up temp key", async () => {
    const initial = await generateAndStoreDeviceKeyPair();

    // Begin replacement -> generates key in temporary slot without touching primary_ecdsa_p256
    const pending = await generateAndStorePendingReplacementKeyPair();
    expect(pending.publicKeySpkiBase64).not.toBe(initial.publicKeySpkiBase64);

    const store = stores.get("device_keys")!;
    expect(store.get(KEY_RECORD_ID)?.publicKeySpkiBase64).toBe(initial.publicKeySpkiBase64);
    expect(store.get(PENDING_REPLACEMENT_KEY_ID)?.publicKeySpkiBase64).toBe(
      pending.publicKeySpkiBase64
    );

    const pendingSig = await signWithPendingReplacementKey(
      "nonce-rep-fail",
      "DEVICE_REPLACEMENT",
      "user-1"
    );
    expect(pendingSig?.publicKeySpkiBase64).toBe(pending.publicKeySpkiBase64);

    // Simulated server rejection (incorrect OTP / server error) -> clean up temp key
    await clearPendingReplacementKey();

    expect(store.has(PENDING_REPLACEMENT_KEY_ID)).toBe(false);
    const infoAfterFailure = await getExistingDeviceKeyInfo();
    expect(infoAfterFailure.hasKey).toBe(true);
    expect(infoAfterFailure.publicKeySpkiBase64).toBe(initial.publicKeySpkiBase64);
  });

  it("promotes temporary key to primary_ecdsa_p256 only after server confirms successful replacement", async () => {
    const initial = await generateAndStoreDeviceKeyPair();
    const pending = await generateAndStorePendingReplacementKeyPair();

    const promoted = await promotePendingReplacementKey();
    expect(promoted).toBe(true);

    const store = stores.get("device_keys")!;
    expect(store.has(PENDING_REPLACEMENT_KEY_ID)).toBe(false);

    const info = await getExistingDeviceKeyInfo();
    expect(info.publicKeySpkiBase64).toBe(pending.publicKeySpkiBase64);
    expect(info.publicKeySpkiBase64).not.toBe(initial.publicKeySpkiBase64);
  });

  it("preserves original active key across a simulated browser refresh during an unfinished replacement", async () => {
    const initial = await generateAndStoreDeviceKeyPair();
    await generateAndStorePendingReplacementKeyPair();

    // Simulate browser refresh: UI state is reset and only IndexedDB persists
    const infoAfterRefresh = await getExistingDeviceKeyInfo();
    expect(infoAfterRefresh.available).toBe(true);
    expect(infoAfterRefresh.hasKey).toBe(true);
    expect(infoAfterRefresh.publicKeySpkiBase64).toBe(initial.publicKeySpkiBase64);
  });
});
