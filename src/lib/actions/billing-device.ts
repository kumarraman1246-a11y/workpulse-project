"use server";

import crypto from "crypto";
import { z } from "zod";
import {
  BillingDeviceStatus,
  BillingSecurityEventType,
  BillingVerificationType,
  Prisma,
} from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { verifyUserForAction } from "@/lib/session";
import { checkRateLimit } from "@/lib/rate-limit";
import { sendEmail } from "@/lib/email";
import { getTrustedClientIp, maskIpAddress, normalizeIpAddress } from "@/lib/billing-device/ip";
import {
  BillingChallengePurpose,
  computePublicKeyFingerprint,
  consumeAndVerifyBillingChallenge,
  createBillingChallenge,
  validateEcdsaPublicKey,
} from "@/lib/billing-device/crypto-server";
import { recordBillingAuditLog } from "@/lib/billing-device/enforce";

const OTP_EXPIRY_MS = 5 * 60 * 1000; // 5 minutes
const MAX_OTP_ATTEMPTS = 5;

const PurposeSchema = z.enum([
  "BILLING_ACTION",
  "DEVICE_REGISTRATION",
  "DEVICE_REPLACEMENT",
]);

const RegisterDeviceSchema = z.object({
  publicKeySpki: z.string().min(32).max(1024),
  deviceLabel: z.string().trim().min(2).max(80),
  nonce: z.string().min(16).max(128),       
  signature: z.string().min(16).max(512),
}); 

const RequestVerificationOtpSchema = z.object({
  verificationType: z.enum(["IP_CHANGE", "DEVICE_REPLACEMENT"]),
  pendingPublicKeySpki: z.string().min(32).max(1024).optional(),
  pendingDeviceLabel: z.string().trim().min(2).max(80).optional(),
});

const VerifyIpChangeSchema = z.object({
  otp: z.string().trim().regex(/^\d{6}$/, "Enter a valid 6-digit verification code."),
  nonce: z.string().min(16).max(128),
  signature: z.string().min(16).max(512),
});

const ReplaceDeviceSchema = z.object({
  otp: z.string().trim().regex(/^\d{6}$/, "Enter a valid 6-digit verification code."),
  newPublicKeySpki: z.string().min(32).max(1024),
  newDeviceLabel: z.string().trim().min(2).max(80),
  nonce: z.string().min(16).max(128),
  signature: z.string().min(16).max(512),
});

export interface BillingDeviceSummaryDto {
  id: string;
  deviceLabel: string;
  status: BillingDeviceStatus;
  maskedIp: string;
  ipFamily: string;
  ipMatchesCurrentRequest: boolean;
  publicKeyFingerprint: string;
  registeredAt: string;
  lastVerifiedAt: string;
  lastSeenAt: string;
}

export interface BillingAuditLogSummaryDto {
  id: string;
  eventType: BillingSecurityEventType;
  previousMaskedIp: string | null;
  currentMaskedIp: string | null;
  detail: string | null;
  success: boolean;
  createdAt: string;
}

function hashOtp(otp: string): string {
  return crypto.createHash("sha256").update(otp.trim()).digest("hex");
}

/**
 * Fetches the authenticated freelancer's active billing device status and recent security audit logs.
 * Never exposes full raw IP addresses or raw public keys.
 */
export async function getBillingDeviceStatusAction(): Promise<{
  success: boolean;
  freelancerId?: string;
  device?: BillingDeviceSummaryDto | null;
  currentMaskedIp?: string;
  currentIpFamily?: "IPv4" | "IPv6";
  auditLogs?: BillingAuditLogSummaryDto[];
  error?: string;
}> {
  const authRes = await verifyUserForAction(
    "FREELANCER",
    "Unauthorized: Only freelancer accounts can manage billing devices.",
    { requireEmailVerified: false }
  );
  if (!authRes.success) {
    return { success: false, error: authRes.error };
  }
  const user = authRes.user;
  const currentIp = await getTrustedClientIp();

  try {
    const [activeDevice, logs] = await Promise.all([
      prisma.registeredBillingDevice.findFirst({
        where: {
          freelancerId: user.id,
          status: BillingDeviceStatus.ACTIVE,
        },
      }),
      prisma.billingSecurityAuditLog.findMany({
        where: { freelancerId: user.id },
        orderBy: { createdAt: "desc" },
        take: 10,
      }),
    ]);

    const normalizedStored = activeDevice
      ? normalizeIpAddress(activeDevice.registeredIp)
      : null;

    return {
      success: true,
      freelancerId: user.id,
      currentMaskedIp: maskIpAddress(currentIp.ip),
      currentIpFamily: currentIp.family,
      device: activeDevice
        ? {
            id: activeDevice.id,
            deviceLabel: activeDevice.deviceLabel,
            status: activeDevice.status,
            maskedIp: maskIpAddress(activeDevice.registeredIp),
            ipFamily: activeDevice.ipFamily,
            ipMatchesCurrentRequest:
              normalizedStored !== null && normalizedStored.ip === currentIp.ip,
            publicKeyFingerprint: activeDevice.publicKeyFingerprint.slice(0, 16),
            registeredAt: activeDevice.registeredAt.toISOString(),
            lastVerifiedAt: activeDevice.lastVerifiedAt.toISOString(),
            lastSeenAt: activeDevice.lastSeenAt.toISOString(),
          }
        : null,
      auditLogs: logs.map((log) => ({
        id: log.id,
        eventType: log.eventType,
        previousMaskedIp: log.previousIp ? maskIpAddress(log.previousIp) : null,
        currentMaskedIp: log.currentIp ? maskIpAddress(log.currentIp) : null,
        detail: log.detail,
        success: log.success,
        createdAt: log.createdAt.toISOString(),
      })),
    };
  } catch (error) {
    console.error(
      "[WorkPulse Billing Device Status Error]:",
      error instanceof Error ? error.message : "Database error"
    );
    return {
      success: false,
      error: "Failed to load billing device security status.",
    };
  }
}

/**
 * Issues a single-use cryptographic challenge nonce for the authenticated freelancer.
 */
export async function issueBillingChallengeAction(
  purpose: BillingChallengePurpose
): Promise<{
  success: boolean;
  nonce?: string;
  freelancerId?: string;
  error?: string;
}> {
  const authRes = await verifyUserForAction(
    "FREELANCER",
    "Unauthorized: Only freelancer accounts can request billing challenges."
  );
  if (!authRes.success) {
    return { success: false, error: authRes.error };
  }
  const user = authRes.user;

  const parsedPurpose = PurposeSchema.safeParse(purpose);
  if (!parsedPurpose.success) {
    return { success: false, error: "Invalid challenge purpose." };
  }

  const rateLimit = await checkRateLimit(`billing-challenge:${user.id}`, {
    limit: 30,
    windowMs: 60_000,
  });
  if (!rateLimit.success) {
    return {
      success: false,
      error: "Too many security challenge requests. Please wait a moment.",
    };
  }

  try {
    const challenge = await createBillingChallenge(user.id, parsedPurpose.data);
    return {
      success: true,
      nonce: challenge.nonce,
      freelancerId: user.id,
    };
  } catch (error) {
    console.error(
      "[WorkPulse Billing Challenge Error]:",
      error instanceof Error ? error.message : "Database error"
    );
    return {
      success: false,
      error: "Failed to initialize cryptographic challenge.",
    };
  }
}

/**
 * Registers the freelancer's single active billing device after verifying Web Crypto
 * private-key possession via a single-use challenge signature.
 * Refuses to overwrite an existing ACTIVE device (must use replaceBillingDeviceAction).
 */
export async function registerBillingDeviceAction(input: unknown): Promise<{
  success: boolean;
  device?: BillingDeviceSummaryDto;
  error?: string;
}> {
  const authRes = await verifyUserForAction(
    "FREELANCER",
    "Unauthorized: Only verified freelancer accounts can register a billing device."
  );
  if (!authRes.success) {
    return { success: false, error: authRes.error };
  }
  const user = authRes.user;

  const parsed = RegisterDeviceSchema.safeParse(input);
  if (!parsed.success) {
    return {
      success: false,
      error: parsed.error.issues[0]?.message || "Invalid device registration payload.",
    };
  }

  const { publicKeySpki, deviceLabel, nonce, signature } = parsed.data;
  const isValidKey = await validateEcdsaPublicKey(publicKeySpki);
  if (!isValidKey) {
    return { success: false, error: "Invalid device cryptographic public key." };
  }

  const isSigValid = await consumeAndVerifyBillingChallenge({
    freelancerId: user.id,
    purpose: "DEVICE_REGISTRATION",
    nonce,
    signatureBase64: signature,
    publicKeySpkiBase64: publicKeySpki,
  });

  if (!isSigValid) {
    return {
      success: false,
      error: "Device cryptographic proof failed or expired. Please try again.",
    };
  }

  const currentIp = await getTrustedClientIp();
  const fingerprint = computePublicKeyFingerprint(publicKeySpki);

  try {
    const created = await prisma.$transaction(async (tx) => {
      const existingActive = await tx.registeredBillingDevice.findFirst({
        where: {
          freelancerId: user.id,
          status: BillingDeviceStatus.ACTIVE,
        },
        select: { id: true },
      });

      if (existingActive) {
        throw new Error("ACTIVE_DEVICE_EXISTS");
      }

      const now = new Date();
      return tx.registeredBillingDevice.create({
        data: {
          freelancerId: user.id,
          activeKey: user.id,
          publicKey: publicKeySpki.trim(),
          publicKeyFingerprint: fingerprint,
          deviceLabel,
          status: BillingDeviceStatus.ACTIVE,
          registeredIp: currentIp.ip,
          ipFamily: currentIp.family,
          registeredAt: now,
          lastVerifiedAt: now,
          lastSeenAt: now,
        },
      });
    });

    await recordBillingAuditLog({
      freelancerId: user.id,
      deviceId: created.id,
      eventType: BillingSecurityEventType.DEVICE_REGISTERED,
      currentIp: currentIp.ip,
      detail: `Registered device "${created.deviceLabel}"`,
      success: true,
    });
    await recordBillingAuditLog({
      freelancerId: user.id,
      deviceId: created.id,
      eventType: BillingSecurityEventType.DEVICE_VERIFICATION_COMPLETED,
      currentIp: currentIp.ip,
      detail: "Initial cryptographic ownership verified.",
      success: true,
    });

    return {
      success: true,
      device: {
        id: created.id,
        deviceLabel: created.deviceLabel,
        status: created.status,
        maskedIp: maskIpAddress(created.registeredIp),
        ipFamily: created.ipFamily,
        ipMatchesCurrentRequest: true,
        publicKeyFingerprint: created.publicKeyFingerprint.slice(0, 16),
        registeredAt: created.registeredAt.toISOString(),
        lastVerifiedAt: created.lastVerifiedAt.toISOString(),
        lastSeenAt: created.lastSeenAt.toISOString(),
      },
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : "";
    const code = (error as { code?: string })?.code;
    if (
      msg.includes("ACTIVE_DEVICE_EXISTS") ||
      code === "P2002" ||
      msg.includes("E11000")
    ) {
      return {
        success: false,
        error:
          "An active billing device is already registered on your account. Use the Device Replacement flow to switch devices.",
      };
    }

    console.error("[WorkPulse Register Billing Device Error]:", msg || "Database error");
    return {
      success: false,
      error: "Failed to register billing device. Please try again.",
    };
  }
}

/**
 * Sends a 6-digit one-time verification code to the freelancer's verified email address
 * for either IP-change verification or registered device replacement.
 * Never returns or logs the OTP.
 */
export async function requestBillingVerificationOtpAction(input: unknown): Promise<{
  success: boolean;
  message?: string;
  error?: string;
}> {
  const authRes = await verifyUserForAction(
    "FREELANCER",
    "Unauthorized: Only verified freelancer accounts can request device verification."
  );
  if (!authRes.success) {
    return { success: false, error: authRes.error };
  }
  const user = authRes.user;

  const parsed = RequestVerificationOtpSchema.safeParse(input);
  if (!parsed.success) {
    return {
      success: false,
      error: parsed.error.issues[0]?.message || "Invalid verification request.",
    };
  }

  const { verificationType, pendingPublicKeySpki, pendingDeviceLabel } = parsed.data;

  // Enforce resend cooldown (60s) and generation rate limit (5 per 15 minutes)
  const cooldown = await checkRateLimit(`billing-otp-cooldown:${user.id}:${verificationType}`, {
    limit: 1,
    windowMs: 60_000,
  });
  if (!cooldown.success) {
    return {
      success: false,
      error: "Please wait 60 seconds before requesting another verification code.",
    };
  }

  const rateLimit = await checkRateLimit(`billing-otp-send:${user.id}`, {
    limit: 5,
    windowMs: 15 * 60_000,
  });
  if (!rateLimit.success) {
    return {
      success: false,
      error: "Too many verification code requests. Please wait 15 minutes before trying again.",
    };
  }

  try {
    const dbUser = await prisma.user.findUnique({
      where: { id: user.id },
      select: { id: true, email: true, name: true, emailVerified: true },
    });

    if (!dbUser || !dbUser.email || !dbUser.emailVerified) {
      return {
        success: false,
        error: "Your account email must be verified before completing billing security verification.",
      };
    }

    const activeDevice = await prisma.registeredBillingDevice.findFirst({
      where: {
        freelancerId: user.id,
        status: BillingDeviceStatus.ACTIVE,
      },
      select: { id: true },
    });

    if (verificationType === "IP_CHANGE" && !activeDevice) {
      return {
        success: false,
        error: "No active registered billing device found to re-verify.",
      };
    }

    if (pendingPublicKeySpki) {
      const validKey = await validateEcdsaPublicKey(pendingPublicKeySpki);
      if (!validKey) {
        return { success: false, error: "Invalid replacement device key." };
      }
    }

    const currentIp = await getTrustedClientIp();
    const otp = crypto.randomInt(100000, 1000000).toString();
    const otpHash = hashOtp(otp);
    const expiresAt = new Date(Date.now() + OTP_EXPIRY_MS);

    await prisma.$transaction(async (tx) => {
      await tx.billingDeviceVerification.deleteMany({
        where: {
          freelancerId: user.id,
          verificationType: verificationType as BillingVerificationType,
          verifiedAt: null,
        },
      });

      await tx.billingDeviceVerification.create({
        data: {
          freelancerId: user.id,
          deviceId: activeDevice?.id ?? null,
          verificationType: verificationType as BillingVerificationType,
          otpHash,
          targetIp: currentIp.ip,
          targetIpFamily: currentIp.family,
          pendingPublicKey: pendingPublicKeySpki?.trim() ?? null,
          pendingDeviceLabel: pendingDeviceLabel?.trim() ?? null,
          expiresAt,
        },
      });
    });

    const actionLabel =
      verificationType === "IP_CHANGE"
        ? "network IP change verification"
        : "registered billing device replacement";

    const emailRes = await sendEmail({
      to: dbUser.email,
      subject: `${otp} is your WorkPulse billing security code`,
      text: `Hello ${dbUser.name || "Freelancer"},\n\nUse this 6-digit code to approve ${actionLabel}: ${otp}\n\nThis code expires in 5 minutes and can only be used once. If you did not request this, secure your account immediately.`,
      html: `<p>Hello ${dbUser.name || "Freelancer"},</p><p>Use this 6-digit code to approve <strong>${actionLabel}</strong>:</p><p style="font-size:28px;font-weight:bold;letter-spacing:6px;">${otp}</p><p>This code expires in <strong>5 minutes</strong> and can only be used once. If you did not request this, change your password immediately.</p>`,
    });

    if (!emailRes.success) {
      return {
        success: false,
        error: emailRes.error || "Failed to send verification code email.",
      };
    }

    return {
      success: true,
      message: "A 6-digit security verification code has been sent to your verified email.",
    };
  } catch (error) {
    console.error(
      "[WorkPulse Request Billing Verification OTP Error]:",
      error instanceof Error ? error.message : "Database/Email error"
    );
    return {
      success: false,
      error: "Failed to dispatch verification code. Please try again.",
    };
  }
}

/**
 * Verifies an IP-change OTP + cryptographic device signature from the registered device,
 * then atomically updates the registered device's approved public IP.
 */
export async function verifyIpChangeOtpAction(input: unknown): Promise<{
  success: boolean;
  maskedIp?: string;
  error?: string;
}> {
  const authRes = await verifyUserForAction(
    "FREELANCER",
    "Unauthorized: Only verified freelancer accounts can verify network changes."
  );
  if (!authRes.success) {
    return { success: false, error: authRes.error };
  }
  const user = authRes.user;

  const parsed = VerifyIpChangeSchema.safeParse(input);
  if (!parsed.success) {
    return {
      success: false,
      error: parsed.error.issues[0]?.message || "Invalid verification code.",
    };
  }

  const rateLimit = await checkRateLimit(`billing-otp-verify:${user.id}`, {
    limit: 10,
    windowMs: 15 * 60_000,
  });
  if (!rateLimit.success) {
    return {
      success: false,
      error: "Too many verification attempts. Please wait 15 minutes before trying again.",
    };
  }

  const { otp, nonce, signature } = parsed.data;
  const currentIp = await getTrustedClientIp();

  try {
    const activeDevice = await prisma.registeredBillingDevice.findFirst({
      where: {
        freelancerId: user.id,
        status: BillingDeviceStatus.ACTIVE,
      },
    });

    if (!activeDevice) {
      return {
        success: false,
        error: "No active registered billing device found.",
      };
    }

    // Must prove possession of the SAME registered device's private key
    const isSigValid = await consumeAndVerifyBillingChallenge({
      freelancerId: user.id,
      purpose: "BILLING_ACTION",
      nonce,
      signatureBase64: signature,
      publicKeySpkiBase64: activeDevice.publicKey,
    });

    if (!isSigValid) {
      await recordBillingAuditLog({
        freelancerId: user.id,
        deviceId: activeDevice.id,
        eventType: BillingSecurityEventType.IP_REVERIFICATION_FAILED,
        previousIp: activeDevice.registeredIp,
        currentIp: currentIp.ip,
        detail: "Device cryptographic signature invalid during IP verification.",
        success: false,
      });
      return {
        success: false,
        error: "Registered device signature verification failed. Please use your registered device.",
      };
    }

    const incomingHash = hashOtp(otp);
    const now = new Date();

    const txOutcome = await prisma.$transaction(async (tx) => {
      const verification = await tx.billingDeviceVerification.findFirst({
        where: {
          freelancerId: user.id,
          verificationType: BillingVerificationType.IP_CHANGE,
          verifiedAt: null,
        },
        orderBy: { createdAt: "desc" },
      });

      if (!verification) {
        return { ok: false as const, error: "No active verification request found. Please request a new code." };
      }

      if (verification.expiresAt <= now) {
        return { ok: false as const, error: "Verification code has expired. Please request a new code." };
      }

      if (verification.attempts >= MAX_OTP_ATTEMPTS) {
        return { ok: false as const, error: "Maximum verification attempts exceeded. Please request a new code." };
      }

      const normalizedTargetIp = normalizeIpAddress(verification.targetIp);
      if (!normalizedTargetIp || normalizedTargetIp.ip !== currentIp.ip) {
        return {
          ok: false as const,
          error:
            "Your network IP changed since this verification code was issued. Please request a new verification code.",
        };
      }

      if (verification.otpHash !== incomingHash) {
        await tx.billingDeviceVerification.update({
          where: { id: verification.id },
          data: { attempts: { increment: 1 } },
        });
        return { ok: false as const, error: "Invalid verification code. Please try again." };
      }

      // Atomically mark OTP used (prevents replay & concurrent double-consumption)
      const consumed = await tx.billingDeviceVerification.updateMany({
        where: {
          id: verification.id,
          verifiedAt: null,
          expiresAt: { gt: now },
        },
        data: {
          verifiedAt: now,
        },
      });

      if (consumed.count !== 1) {
        return { ok: false as const, error: "Verification code has already been used. Please request a new code." };
      }

      await tx.registeredBillingDevice.update({
        where: { id: activeDevice.id },
        data: {
          registeredIp: currentIp.ip,
          ipFamily: currentIp.family,
          lastVerifiedAt: now,
          lastSeenAt: now,
        },
      });

      return { ok: true as const };
    });

    if (!txOutcome.ok) {
      await recordBillingAuditLog({
        freelancerId: user.id,
        deviceId: activeDevice.id,
        eventType: BillingSecurityEventType.IP_REVERIFICATION_FAILED,
        previousIp: activeDevice.registeredIp,
        currentIp: currentIp.ip,
        detail: txOutcome.error,
        success: false,
      });
      return { success: false, error: txOutcome.error };
    }

    await recordBillingAuditLog({
      freelancerId: user.id,
      deviceId: activeDevice.id,
      eventType: BillingSecurityEventType.IP_REVERIFICATION_SUCCESS,
      previousIp: activeDevice.registeredIp,
      currentIp: currentIp.ip,
      detail: "Approved IP update after email OTP and device signature verification.",
      success: true,
    });

    return {
      success: true,
      maskedIp: maskIpAddress(currentIp.ip),
    };
  } catch (error) {
    console.error(
      "[WorkPulse Verify IP Change Error]:",
      error instanceof Error ? error.message : "Database error"
    );
    return {
      success: false,
      error: "Failed to verify network change. Please try again.",
    };
  }
}

/**
 * Replaces the freelancer's registered billing device atomically:
 * 1. Verifies email OTP (DEVICE_REPLACEMENT).
 * 2. Verifies Web Crypto signature from the NEW replacement device.
 * 3. Atomically revokes any existing ACTIVE device and registers the new ACTIVE device.
 */
export async function replaceBillingDeviceAction(input: unknown): Promise<{
  success: boolean;
  device?: BillingDeviceSummaryDto;
  error?: string;
}> {
  const authRes = await verifyUserForAction(
    "FREELANCER",
    "Unauthorized: Only verified freelancer accounts can replace their registered billing device."
  );
  if (!authRes.success) {
    return { success: false, error: authRes.error };
  }
  const user = authRes.user;

  const parsed = ReplaceDeviceSchema.safeParse(input);
  if (!parsed.success) {
    return {
      success: false,
      error: parsed.error.issues[0]?.message || "Invalid device replacement payload.",
    };
  }

  const rateLimit = await checkRateLimit(`billing-otp-verify:${user.id}`, {
    limit: 10,
    windowMs: 15 * 60_000,
  });
  if (!rateLimit.success) {
    return {
      success: false,
      error: "Too many verification attempts. Please wait 15 minutes before trying again.",
    };
  }

  const { otp, newPublicKeySpki, newDeviceLabel, nonce, signature } = parsed.data;
  const isValidKey = await validateEcdsaPublicKey(newPublicKeySpki);
  if (!isValidKey) {
    return { success: false, error: "Invalid replacement device public key." };
  }

  const isSigValid = await consumeAndVerifyBillingChallenge({
    freelancerId: user.id,
    purpose: "DEVICE_REPLACEMENT",
    nonce,
    signatureBase64: signature,
    publicKeySpkiBase64: newPublicKeySpki,
  });

  if (!isSigValid) {
    return {
      success: false,
      error: "Replacement device cryptographic verification failed. Please try again.",
    };
  }

  const currentIp = await getTrustedClientIp();
  const fingerprint = computePublicKeyFingerprint(newPublicKeySpki);
  const incomingHash = hashOtp(otp);
  const now = new Date();

  try {
    const txOutcome = await prisma.$transaction(async (tx) => {
      // Serialize concurrent replacement attempts on the freelancer's User document
      if (tx.user?.update) {
        await tx.user.update({
          where: { id: user.id },
          data: { updatedAt: now },
          select: { id: true },
        });
      }

      const verification = await tx.billingDeviceVerification.findFirst({
        where: {
          freelancerId: user.id,
          verificationType: BillingVerificationType.DEVICE_REPLACEMENT,
          verifiedAt: null,
        },
        orderBy: { createdAt: "desc" },
      });

      if (!verification) {
        return { ok: false as const, error: "No active device replacement request found. Please request a verification code." };
      }

      if (verification.expiresAt <= now) {
        return { ok: false as const, error: "Verification code has expired. Please request a new code." };
      }

      if (verification.attempts >= MAX_OTP_ATTEMPTS) {
        return { ok: false as const, error: "Maximum verification attempts exceeded. Please request a new code." };
      }

      if (verification.otpHash !== incomingHash) {
        await tx.billingDeviceVerification.update({
          where: { id: verification.id },
          data: { attempts: { increment: 1 } },
        });
        return { ok: false as const, error: "Invalid verification code. Please try again." };
      }

      const consumed = await tx.billingDeviceVerification.updateMany({
        where: {
          id: verification.id,
          verifiedAt: null,
          expiresAt: { gt: now },
        },
        data: { verifiedAt: now },
      });

      if (consumed.count !== 1) {
        return { ok: false as const, error: "Verification code has already been used." };
      }

      // Revoke any existing ACTIVE device(s)
      const previousActive = await tx.registeredBillingDevice.findMany({
        where: {
          freelancerId: user.id,
          status: BillingDeviceStatus.ACTIVE,
        },
        select: { id: true, registeredIp: true, deviceLabel: true },
      });

      for (const oldDev of previousActive) {
        await tx.registeredBillingDevice.update({
          where: { id: oldDev.id },
          data: {
            status: BillingDeviceStatus.REVOKED,
            activeKey: `revoked:${oldDev.id}`,
          },
        });
      }

      const created = await tx.registeredBillingDevice.create({
        data: {
          freelancerId: user.id,
          activeKey: user.id,
          publicKey: newPublicKeySpki.trim(),
          publicKeyFingerprint: fingerprint,
          deviceLabel: newDeviceLabel,
          status: BillingDeviceStatus.ACTIVE,
          registeredIp: currentIp.ip,
          ipFamily: currentIp.family,
          registeredAt: now,
          lastVerifiedAt: now,
          lastSeenAt: now,
        },
      });

      return { ok: true as const, created, previousActive };
    });

    if (!txOutcome.ok) {
      return { success: false, error: txOutcome.error };
    }

    for (const oldDev of txOutcome.previousActive) {
      await recordBillingAuditLog({
        freelancerId: user.id,
        deviceId: oldDev.id,
        eventType: BillingSecurityEventType.DEVICE_REVOKED,
        previousIp: oldDev.registeredIp,
        currentIp: currentIp.ip,
        detail: `Revoked "${oldDev.deviceLabel}" during device replacement.`,
        success: true,
      });
    }

    await recordBillingAuditLog({
      freelancerId: user.id,
      deviceId: txOutcome.created.id,
      eventType: BillingSecurityEventType.DEVICE_REPLACED,
      currentIp: currentIp.ip,
      detail: `Replaced active billing device with "${txOutcome.created.deviceLabel}".`,
      success: true,
    });

    return {
      success: true,
      device: {
        id: txOutcome.created.id,
        deviceLabel: txOutcome.created.deviceLabel,
        status: txOutcome.created.status,
        maskedIp: maskIpAddress(txOutcome.created.registeredIp),
        ipFamily: txOutcome.created.ipFamily,
        ipMatchesCurrentRequest: true,
        publicKeyFingerprint: txOutcome.created.publicKeyFingerprint.slice(0, 16),
        registeredAt: txOutcome.created.registeredAt.toISOString(),
        lastVerifiedAt: txOutcome.created.lastVerifiedAt.toISOString(),
        lastSeenAt: txOutcome.created.lastSeenAt.toISOString(),
      },
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : "";
    const code = (error as { code?: string })?.code;
    if (code === "P2002" || msg.includes("E11000") || msg.includes("WriteConflict")) {
      return {
        success: false,
        error: "Concurrent device replacement detected. Please try again.",
      };
    }

    console.error("[WorkPulse Replace Billing Device Error]:", msg || "Database error");
    return {
      success: false,
      error: "Failed to replace billing device. Please try again.",
    };
  }
}
