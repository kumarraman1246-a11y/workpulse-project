"use client";

const DB_NAME = "workpulse_billing_security";
const DB_VERSION = 1;
const STORE_NAME = "device_keys";
export const KEY_RECORD_ID = "primary_ecdsa_p256";
export const PENDING_REPLACEMENT_KEY_ID = "pending_replacement_ecdsa_p256";

export type BillingChallengePurpose =
  | "BILLING_ACTION"
  | "DEVICE_REGISTRATION"
  | "DEVICE_REPLACEMENT";

interface StoredKeyRecord {
  id: string;
  privateKey: CryptoKey;
  publicKeySpkiBase64: string;
  createdAt: string;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function isDeviceCryptoSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.indexedDB !== "undefined" &&
    typeof window.crypto !== "undefined" &&
    typeof window.crypto.subtle !== "undefined"
  );
}

function openKeyDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!isDeviceCryptoSupported()) {
      reject(new Error("Web Crypto or IndexedDB is unavailable in this browser."));
      return;
    }

    const request = window.indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "id" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error || new Error("Failed to open IndexedDB key store."));
  });
}

async function readKeyRecord(recordId: string = KEY_RECORD_ID): Promise<StoredKeyRecord | null> {
  const db = await openKeyDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(recordId);
      req.onsuccess = () => resolve((req.result as StoredKeyRecord) || null);
      req.onerror = () => reject(req.error || new Error("Failed to read device key."));
    });
  } finally {
    db.close();
  }
}

async function writeKeyRecord(record: StoredKeyRecord): Promise<void> {
  const db = await openKeyDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const req = store.put(record);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error || new Error("Failed to store device key."));
    });
  } finally {
    db.close();
  }
}

async function deleteKeyRecord(recordId: string): Promise<void> {
  if (!isDeviceCryptoSupported()) return;
  const db = await openKeyDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const req = store.delete(recordId);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error || new Error("Failed to remove temporary device key."));
    });
  } finally {
    db.close();
  }
}

/**
 * Checks whether this browser currently holds a non-extractable ECDSA P-256 key pair
 * in IndexedDB without creating a new one.
 */
export async function getExistingDeviceKeyInfo(): Promise<{
  available: boolean;
  hasKey: boolean;
  publicKeySpkiBase64?: string;
}> {
  if (!isDeviceCryptoSupported()) {
    return { available: false, hasKey: false };
  }
  try {
    const record = await readKeyRecord();
    if (record?.privateKey && record?.publicKeySpkiBase64) {
      return {
        available: true,
        hasKey: true,
        publicKeySpkiBase64: record.publicKeySpkiBase64,
      };
    }
    return { available: true, hasKey: false };
  } catch {
    return { available: false, hasKey: false };
  }
}

async function generateAndStoreKeyPairUnderId(recordId: string): Promise<{
  publicKeySpkiBase64: string;
}> {
  if (!isDeviceCryptoSupported()) {
    throw new Error("Browser storage or Web Crypto API is unavailable.");
  }

  const keyPair = await window.crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    false, // Non-extractable private key
    ["sign", "verify"]
  );

  const spkiBuffer = await window.crypto.subtle.exportKey("spki", keyPair.publicKey);
  const publicKeySpkiBase64 = arrayBufferToBase64(spkiBuffer);

  await writeKeyRecord({
    id: recordId,
    privateKey: keyPair.privateKey,
    publicKeySpkiBase64,
    createdAt: new Date().toISOString(),
  });

  return { publicKeySpkiBase64 };
}

/**
 * Generates a fresh non-extractable ECDSA P-256 key pair in IndexedDB
 * (explicitly invoked only during user-initiated initial registration).
 */
export async function generateAndStoreDeviceKeyPair(): Promise<{
  publicKeySpkiBase64: string;
}> {
  return generateAndStoreKeyPairUnderId(KEY_RECORD_ID);
}

/**
 * Generates a non-extractable replacement key pair under a temporary IndexedDB key
 * so the existing primary key is preserved if replacement fails or is cancelled.
 */
export async function generateAndStorePendingReplacementKeyPair(): Promise<{
  publicKeySpkiBase64: string;
}> {
  return generateAndStoreKeyPairUnderId(PENDING_REPLACEMENT_KEY_ID);
}

/**
 * Promotes the temporary replacement key to the primary IndexedDB slot after
 * server confirmation, then removes the temporary record.
 */
export async function promotePendingReplacementKey(): Promise<boolean> {
  const pending = await readKeyRecord(PENDING_REPLACEMENT_KEY_ID);
  if (!pending?.privateKey || !pending?.publicKeySpkiBase64) {
    return false;
  }

  await writeKeyRecord({
    id: KEY_RECORD_ID,
    privateKey: pending.privateKey,
    publicKeySpkiBase64: pending.publicKeySpkiBase64,
    createdAt: pending.createdAt,
  });
  await deleteKeyRecord(PENDING_REPLACEMENT_KEY_ID);
  return true;
}

/**
 * Safely removes any leftover temporary replacement key without touching primary_ecdsa_p256.
 */
export async function clearPendingReplacementKey(): Promise<void> {
  try {
    await deleteKeyRecord(PENDING_REPLACEMENT_KEY_ID);
  } catch {
    // Ignore cleanup errors
  }
}

async function signChallengeWithRecordId(
  recordId: string,
  nonce: string,
  purpose: BillingChallengePurpose,
  freelancerId: string
): Promise<{ signatureBase64: string; publicKeySpkiBase64: string } | null> {
  if (!isDeviceCryptoSupported()) {
    return null;
  }

  const record = await readKeyRecord(recordId);
  if (!record?.privateKey || !record?.publicKeySpkiBase64) {
    return null;
  }

  const payload = new TextEncoder().encode(`${nonce}:${purpose}:${freelancerId}`);
  const signatureBuffer = await window.crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    record.privateKey,
    payload
  );

  return {
    signatureBase64: arrayBufferToBase64(signatureBuffer),
    publicKeySpkiBase64: record.publicKeySpkiBase64,
  };
}

/**
 * Signs a server-issued single-use challenge nonce using the primary non-extractable private key.
 */
export async function signBillingChallenge(
  nonce: string,
  purpose: BillingChallengePurpose,
  freelancerId: string
): Promise<{ signatureBase64: string; publicKeySpkiBase64: string } | null> {
  return signChallengeWithRecordId(KEY_RECORD_ID, nonce, purpose, freelancerId);
}

/**
 * Signs a server-issued replacement challenge nonce using the temporary replacement private key.
 */
export async function signWithPendingReplacementKey(
  nonce: string,
  purpose: BillingChallengePurpose,
  freelancerId: string
): Promise<{ signatureBase64: string; publicKeySpkiBase64: string } | null> {
  return signChallengeWithRecordId(
    PENDING_REPLACEMENT_KEY_ID,
    nonce,
    purpose,
    freelancerId
  );
}

/**
 * Derives a simple, non-invasive device label from standard browser metadata.
 */
export function getFriendlyDeviceLabel(): string {
  if (typeof navigator === "undefined") return "Web Browser";
  const ua = navigator.userAgent || "";
  let os = "Desktop";
  if (/Windows/i.test(ua)) os = "Windows PC";
  else if (/Macintosh|Mac OS X/i.test(ua)) os = "Mac";
  else if (/Linux/i.test(ua)) os = "Linux PC";
  else if (/Android/i.test(ua)) os = "Android";
  else if (/iPhone|iPad/i.test(ua)) os = "iOS Device";

  let browser = "Browser";
  if (/Edg\//i.test(ua)) browser = "Edge";
  else if (/Chrome\//i.test(ua)) browser = "Chrome";
  else if (/Firefox\//i.test(ua)) browser = "Firefox";
  else if (/Safari\//i.test(ua)) browser = "Safari";

  return `${os} (${browser})`;
}
