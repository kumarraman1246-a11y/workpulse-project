import { BillingDeviceStatus, BillingSecurityEventType } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getTrustedClientIp, normalizeIpAddress } from "./ip";
import { consumeAndVerifyBillingChallenge } from "./crypto-server";

export type BillingDeviceFailureCode =
  | "DEVICE_NOT_REGISTERED"
  | "UNRECOGNIZED_DEVICE"
  | "IP_VERIFICATION_REQUIRED";

export interface BillingDeviceCheckResult {
  ok: boolean;
  code?: BillingDeviceFailureCode;
  error?: string;
  deviceId?: string;
  currentIp?: string;
  ipFamily?: "IPv4" | "IPv6";
}

export const BILLING_RESTRICTED_MESSAGE =
  "Billing restricted: This device is not registered for hourly billing on your account. Please use your registered device or complete secure device verification.";

export const NETWORK_VERIFICATION_REQUIRED_MESSAGE =
  "Network verification required: Your registered device is being used from a different network. Verify your account to continue hourly billing.";

/**
 * Safely appends an audit entry to BillingSecurityAuditLog without breaking primary flows.
 */
export async function recordBillingAuditLog(params: {
  freelancerId: string;
  deviceId?: string | null;
  eventType: BillingSecurityEventType;
  previousIp?: string | null;
  currentIp?: string | null;
  detail?: string | null;
  success: boolean;
}): Promise<void> {
  try {
    if (!prisma.billingSecurityAuditLog?.create) return;
    await prisma.billingSecurityAuditLog.create({
      data: {
        freelancerId: params.freelancerId,
        deviceId: params.deviceId ?? null,
        eventType: params.eventType,
        previousIp: params.previousIp ?? null,
        currentIp: params.currentIp ?? null,
        detail: params.detail ?? null,
        success: params.success,
      },
    });
  } catch (err) {
    console.warn(
      "[WorkPulse Billing Security Audit Notice]:",
      err instanceof Error ? err.message : "Audit log skipped"
    );
  }
}

/**
 * Authoritative server-side enforcement for all billable time activation & snapshot paths.
 * Verifies:
 * 1. An ACTIVE RegisteredBillingDevice exists for the freelancer.
 * 2. A valid single-use server challenge signature proves possession of the registered non-extractable key.
 * 3. The normalized trusted public IP matches the registered IP.
 */
export async function verifyBillingDeviceForWork(params: {
  freelancerId: string;
  nonce?: string;
  signature?: string;
}): Promise<BillingDeviceCheckResult> {
  const trustedIp = await getTrustedClientIp();

  const activeDevice = await prisma.registeredBillingDevice.findFirst({
    where: {
      freelancerId: params.freelancerId,
      status: BillingDeviceStatus.ACTIVE,
    },
    select: {
      id: true,
      publicKey: true,
      registeredIp: true,
      ipFamily: true,
      status: true,
    },
  });

  if (!activeDevice) {
    await recordBillingAuditLog({
      freelancerId: params.freelancerId,
      eventType: BillingSecurityEventType.BILLING_START_REJECTED,
      currentIp: trustedIp.ip,
      detail: "No active registered billing device found.",
      success: false,
    });
    return {
      ok: false,
      code: "DEVICE_NOT_REGISTERED",
      error: BILLING_RESTRICTED_MESSAGE,
      currentIp: trustedIp.ip,
      ipFamily: trustedIp.family,
    };
  }

  // Verify cryptographic challenge possession (never trust client-supplied device IDs or IP alone)
  if (!params.nonce || !params.signature) {
    await recordBillingAuditLog({
      freelancerId: params.freelancerId,
      deviceId: activeDevice.id,
      eventType: BillingSecurityEventType.UNRECOGNIZED_DEVICE_ATTEMPT,
      previousIp: activeDevice.registeredIp,
      currentIp: trustedIp.ip,
      detail: "Missing cryptographic challenge proof.",
      success: false,
    });
    return {
      ok: false,
      code: "UNRECOGNIZED_DEVICE",
      error: BILLING_RESTRICTED_MESSAGE,
      deviceId: activeDevice.id,
      currentIp: trustedIp.ip,
      ipFamily: trustedIp.family,
    };
  }

  const isSignatureValid = await consumeAndVerifyBillingChallenge({
    freelancerId: params.freelancerId,
    purpose: "BILLING_ACTION",
    nonce: params.nonce,
    signatureBase64: params.signature,
    publicKeySpkiBase64: activeDevice.publicKey,
  });

  if (!isSignatureValid) {
    await recordBillingAuditLog({
      freelancerId: params.freelancerId,
      deviceId: activeDevice.id,
      eventType: BillingSecurityEventType.UNRECOGNIZED_DEVICE_ATTEMPT,
      previousIp: activeDevice.registeredIp,
      currentIp: trustedIp.ip,
      detail: "Device signature verification failed.",
      success: false,
    });
    return {
      ok: false,
      code: "UNRECOGNIZED_DEVICE",
      error: BILLING_RESTRICTED_MESSAGE,
      deviceId: activeDevice.id,
      currentIp: trustedIp.ip,
      ipFamily: trustedIp.family,
    };
  }

  // Exact normalized public IP comparison
  const normalizedStored = normalizeIpAddress(activeDevice.registeredIp);
  const ipMatches = normalizedStored !== null && normalizedStored.ip === trustedIp.ip;

  if (!ipMatches) {
    await recordBillingAuditLog({
      freelancerId: params.freelancerId,
      deviceId: activeDevice.id,
      eventType: BillingSecurityEventType.IP_CHANGED,
      previousIp: activeDevice.registeredIp,
      currentIp: trustedIp.ip,
      detail: "Registered device used from a different public IP.",
      success: false,
    });
    await recordBillingAuditLog({
      freelancerId: params.freelancerId,
      deviceId: activeDevice.id,
      eventType: BillingSecurityEventType.BILLING_START_REJECTED,
      previousIp: activeDevice.registeredIp,
      currentIp: trustedIp.ip,
      detail: "Blocked pending IP-change email verification.",
      success: false,
    });

    return {
      ok: false,
      code: "IP_VERIFICATION_REQUIRED",
      error: NETWORK_VERIFICATION_REQUIRED_MESSAGE,
      deviceId: activeDevice.id,
      currentIp: trustedIp.ip,
      ipFamily: trustedIp.family,
    };
  }

  // Update lastSeenAt (non-blocking)
  prisma.registeredBillingDevice
    .update({
      where: { id: activeDevice.id },
      data: { lastSeenAt: new Date() },
    })
    .catch(() => {});

  return {
    ok: true,
    deviceId: activeDevice.id,
    currentIp: trustedIp.ip,
    ipFamily: trustedIp.family,
  };
}
