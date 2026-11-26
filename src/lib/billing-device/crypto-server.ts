import crypto from "crypto";
import { prisma } from "@/lib/prisma";

const CHALLENGE_TTL_MS = 2 * 60 * 1000; // 2 minutes

export type BillingChallengePurpose =
  | "BILLING_ACTION"
  | "DEVICE_REGISTRATION"
  | "DEVICE_REPLACEMENT";

/**
 * Computes a SHA-256 hex fingerprint of a base64 SPKI public key.
 */
export function computePublicKeyFingerprint(publicKeySpkiBase64: string): string {
  return crypto
    .createHash("sha256")
    .update(publicKeySpkiBase64.trim())
    .digest("hex");
}

/**
 * Validates that a base64-encoded SPKI string imports cleanly as an ECDSA P-256 public key.
 */
export async function validateEcdsaPublicKey(publicKeySpkiBase64: string): Promise<boolean> {
  try {
    const keyBytes = Buffer.from(publicKeySpkiBase64.trim(), "base64");
    if (keyBytes.length < 32 || keyBytes.length > 512) {
      return false;
    }
    await crypto.webcrypto.subtle.importKey(
      "spki",
      keyBytes,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"]
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Verifies an ECDSA P-256 (SHA-256) signature over the canonical challenge message.
 */
export async function verifyChallengeSignature({
  publicKeySpkiBase64,
  nonce,
  purpose,
  freelancerId,
  signatureBase64,
}: {
  publicKeySpkiBase64: string;
  nonce: string;
  purpose: BillingChallengePurpose;
  freelancerId: string;
  signatureBase64: string;
}): Promise<boolean> {
  try {
    if (!publicKeySpkiBase64 || !nonce || !signatureBase64 || !freelancerId) {
      return false;
    }

    const keyBytes = Buffer.from(publicKeySpkiBase64.trim(), "base64");
    const sigBytes = Buffer.from(signatureBase64.trim(), "base64");
    const message = new TextEncoder().encode(`${nonce}:${purpose}:${freelancerId}`);

    const cryptoKey = await crypto.webcrypto.subtle.importKey(
      "spki",
      keyBytes,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"]
    );

    return await crypto.webcrypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      cryptoKey,
      sigBytes,
      message
    );
  } catch {
    return false;
  }
}

/**
 * Generates and persists a single-use cryptographic challenge nonce for a freelancer.
 */
export async function createBillingChallenge(
  freelancerId: string,
  purpose: BillingChallengePurpose
): Promise<{ nonce: string; expiresAt: Date }> {
  const nonce = crypto.randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MS);

  await prisma.billingDeviceChallenge.create({
    data: {
      freelancerId,
      nonce,
      purpose,
      expiresAt,
    },
  });

  return { nonce, expiresAt };
}

/**
 * Atomically consumes a single-use challenge nonce and verifies its ECDSA signature.
 * Prevents challenge replay and cross-user/cross-purpose reuse.
 */
export async function consumeAndVerifyBillingChallenge({
  freelancerId,
  purpose,
  nonce,
  signatureBase64,
  publicKeySpkiBase64,
}: {
  freelancerId: string;
  purpose: BillingChallengePurpose;
  nonce: string;
  signatureBase64: string;
  publicKeySpkiBase64: string;
}): Promise<boolean> {
  if (!nonce || !signatureBase64 || !publicKeySpkiBase64) {
    return false;
  }

  const now = new Date();
  const consumed = await prisma.billingDeviceChallenge.updateMany({
    where: {
      freelancerId,
      nonce,
      purpose,
      usedAt: null,
      expiresAt: { gt: now },
    },
    data: {
      usedAt: now,
    },
  });

  if (consumed.count !== 1) {
    return false;
  }

  return verifyChallengeSignature({
    publicKeySpkiBase64,
    nonce,
    purpose,
    freelancerId,
    signatureBase64,
  });
}
