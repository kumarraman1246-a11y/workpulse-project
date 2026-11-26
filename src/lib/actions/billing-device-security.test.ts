/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach } from "vitest";
import crypto from "crypto";
import {
  extractTrustedIpFromHeaders,
  normalizeIpAddress,
  maskIpAddress,
} from "@/lib/billing-device/ip";
import {
  registerBillingDeviceAction,
  requestBillingVerificationOtpAction,
  verifyIpChangeOtpAction,
  replaceBillingDeviceAction,
} from "./billing-device";
import {
  startTimeTrackingAction,
  pauseTimeTrackingAction,
  resumeTimeTrackingAction,
  stopTimeTrackingAction,
  recordWorkSnapshotAction,
} from "./time-tracker";
import { prisma } from "@/lib/prisma";
import { verifyUserForAction, getCurrentUser } from "@/lib/session";
import { sendEmail } from "@/lib/email";
import {
  BillingDeviceStatus,
  BillingVerificationType,
  ContractStatus,
  PaymentType,
  TimeTrackingStatus,
} from "@prisma/client";
import { resetActiveTimerLocks } from "@/lib/timer-mutex";

let mockRequestHeaders = new Map<string, string>();

vi.mock("next/headers", () => ({
  headers: vi.fn(async () => ({
    get: (name: string) => mockRequestHeaders.get(name.toLowerCase()) ?? null,
  })),
}));

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

vi.mock("@/lib/session", () => ({
  getCurrentUser: vi.fn(),
  verifyUserForAction: vi.fn(),
}));

vi.mock("@/lib/email", () => ({
  sendEmail: vi.fn(),
}));

vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: vi.fn(async () => ({
    success: true,
    limit: 10,
    remaining: 9,
    resetAt: Date.now() + 60_000,
  })),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    contract: {
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    timeEntry: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    timeScreenshot: {
      create: vi.fn(),
      update: vi.fn(),
    },
    activeTimerReservation: {
      findUnique: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      deleteMany: vi.fn(),
    },
    registeredBillingDevice: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    billingDeviceChallenge: {
      create: vi.fn(),
      updateMany: vi.fn(),
    },
    billingDeviceVerification: {
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      deleteMany: vi.fn(),
    },
    billingSecurityAuditLog: {
      create: vi.fn(),
      findMany: vi.fn(),
    },
    $transaction: vi.fn(),
  },
}));

async function createEcdsaKeyPair() {
  const keyPair = await crypto.webcrypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  );
  const spki = await crypto.webcrypto.subtle.exportKey("spki", keyPair.publicKey);
  return {
    privateKey: keyPair.privateKey,
    publicKeySpki: Buffer.from(spki).toString("base64"),
  };
}

async function signPayload(
  privateKey: CryptoKey,
  nonce: string,
  purpose: string,
  freelancerId: string
) {
  const msg = new TextEncoder().encode(`${nonce}:${purpose}:${freelancerId}`);
  const sig = await crypto.webcrypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    privateKey,
    msg
  );
  return Buffer.from(sig).toString("base64");
}

function sha256Hex(val: string) {
  return crypto.createHash("sha256").update(val).digest("hex");
}

describe("Freelancer Single-Device Billing Security & IP Verification", () => {
  const freelancerId = "507f1f77bcf86cd799439011";
  const contractId = "507f1f77bcf86cd799439022";
  const timeEntryId = "507f1f77bcf86cd799439033";

  beforeEach(() => {
    vi.clearAllMocks();
    resetActiveTimerLocks();
    process.env.VERCEL = "1";
    delete process.env.TRUSTED_PROXY_PLATFORM;
    mockRequestHeaders = new Map([["x-vercel-forwarded-for", "203.0.113.10"]]);

    (verifyUserForAction as any).mockResolvedValue({
      success: true,
      user: {
        id: freelancerId,
        role: "FREELANCER",
        email: "nikhil@example.com",
        emailVerified: new Date(),
      },
    });
    (getCurrentUser as any).mockResolvedValue({
      id: freelancerId,
      role: "FREELANCER",
      email: "nikhil@example.com",
      emailVerified: new Date(),
    });
    (prisma.$transaction as any).mockImplementation(async (cb: any) => cb(prisma));
    (prisma.billingDeviceChallenge.updateMany as any).mockResolvedValue({ count: 1 });
    (prisma.registeredBillingDevice.update as any).mockResolvedValue({});
  });

  it("normalizes IPv4, IPv4-mapped IPv6, and canonicalizes IPv6 addresses", () => {
    expect(normalizeIpAddress("::ffff:203.0.113.10")).toEqual({
      ip: "203.0.113.10",
      family: "IPv4",
    });
    expect(normalizeIpAddress("2001:0db8::1")).toEqual({
      ip: "2001:0db8:0000:0000:0000:0000:0000:0001",
      family: "IPv6",
    });
    expect(normalizeIpAddress("2001:db8:0:0:0:0:0:1")).toEqual({
      ip: "2001:0db8:0000:0000:0000:0000:0000:0001",
      family: "IPv6",
    });
    expect(maskIpAddress("203.0.113.10")).toBe("203.0.***.10");
  });

  it("prevents proxy header spoofing by ignoring client-prepended X-Forwarded-For entries and untrusted edge headers on Render/generic proxies", () => {
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    delete process.env.TRUSTED_PROXY_PLATFORM;

    const spoofedHeaders = new Map([
      ["x-vercel-forwarded-for", "198.51.100.1"],
      ["cf-connecting-ip", "198.51.100.2"],
      ["true-client-ip", "198.51.100.3"],
      ["x-forwarded-for", "1.2.3.4, 203.0.113.99"],
    ]);
    const extracted = extractTrustedIpFromHeaders({
      get: (k) => spoofedHeaders.get(k.toLowerCase()) ?? null,
    });
    // On non-Vercel / non-Cloudflare hosts (e.g. Render), spoofed edge headers are ignored
    // and rightmost trusted proxy hop (203.0.113.99) is selected over leftmost 1.2.3.4.
    expect(extracted).toEqual({ ip: "203.0.113.99", family: "IPv4" });

    process.env.VERCEL = "1";
    const vercelHeaders = new Map([
      ["x-forwarded-for", "1.2.3.4"],
      ["x-vercel-forwarded-for", "198.51.100.42"],
    ]);
    expect(
      extractTrustedIpFromHeaders({
        get: (k) => vercelHeaders.get(k.toLowerCase()) ?? null,
      })
    ).toEqual({ ip: "198.51.100.42", family: "IPv4" });
  });

  it("Scenario A: allows billing start, resume, and snapshot on registered device with matching IP", async () => {
    const device1 = await createEcdsaKeyPair();
    const nonce = "nonce-match-ip-1234567890";
    const signature = await signPayload(
      device1.privateKey,
      nonce,
      "BILLING_ACTION",
      freelancerId
    );

    (prisma.registeredBillingDevice.findFirst as any).mockResolvedValue({
      id: "dev-1",
      publicKey: device1.publicKeySpki,
      registeredIp: "203.0.113.10",
      ipFamily: "IPv4",
      status: BillingDeviceStatus.ACTIVE,
    });
    (prisma.contract.findUnique as any).mockResolvedValue({
      id: contractId,
      type: PaymentType.HOURLY,
      status: ContractStatus.ACTIVE,
      hourlyRate: 50,
      freelancerId,
    });
    (prisma.activeTimerReservation.findUnique as any).mockResolvedValue(null);
    (prisma.activeTimerReservation.count as any).mockResolvedValue(0);
    (prisma.activeTimerReservation.deleteMany as any).mockResolvedValue({ count: 0 });
    (prisma.activeTimerReservation.updateMany as any).mockResolvedValue({ count: 1 });
    (prisma.timeEntry.findFirst as any).mockResolvedValue(null);
    (prisma.timeEntry.count as any).mockResolvedValue(0);
    (prisma.activeTimerReservation.create as any).mockResolvedValue({ id: "res-1" });
    (prisma.timeEntry.create as any).mockResolvedValue({
      id: timeEntryId,
      status: TimeTrackingStatus.RECORDING,
    });
    (prisma.timeEntry.findUnique as any).mockResolvedValue({
      id: timeEntryId,
      contractId,
      freelancerId,
      status: TimeTrackingStatus.PAUSED,
      pausedAt: new Date(Date.now() - 5000),
      totalPausedSeconds: 0,
      startTime: new Date(Date.now() - 60000),
      contract: { type: PaymentType.HOURLY },
    });
    (prisma.timeEntry.update as any).mockResolvedValue({
      id: timeEntryId,
      status: TimeTrackingStatus.RECORDING,
    });
    (prisma.timeScreenshot.create as any).mockResolvedValue({
      id: "snap-1",
      timestamp: new Date(),
      activityScore: 50,
    });

    const startRes = await startTimeTrackingAction({
      contractId,
      deviceNonce: nonce,
      deviceSignature: signature,
    });
    expect(startRes.success).toBe(true);

    const resumeRes = await resumeTimeTrackingAction({
      timeEntryId,
      deviceNonce: nonce,
      deviceSignature: signature,
    });
    expect(resumeRes.success).toBe(true);

    (prisma.timeEntry.findUnique as any).mockResolvedValue({
      id: timeEntryId,
      contractId,
      freelancerId,
      status: TimeTrackingStatus.RECORDING,
      startTime: new Date(),
      contract: { type: PaymentType.HOURLY },
    });
    const snapRes = await recordWorkSnapshotAction({
      timeEntryId,
      keystrokes: 50,
      mouseEvents: 50,
      deviceNonce: nonce,
      deviceSignature: signature,
    });
    expect(snapRes.success).toBe(true);
  });

  it("Scenario B: blocks billing when registered device IP changes (including IPv4 to IPv6) and allows after OTP verification", async () => {
    const device1 = await createEcdsaKeyPair();
    const nonce = "nonce-ip-change-1234567890";
    const sig = await signPayload(device1.privateKey, nonce, "BILLING_ACTION", freelancerId);

    // IP changed from IPv4 203.0.113.10 to IPv6 2001:db8::99
    mockRequestHeaders = new Map([["x-vercel-forwarded-for", "2001:db8::99"]]);

    (prisma.registeredBillingDevice.findFirst as any).mockResolvedValue({
      id: "dev-1",
      publicKey: device1.publicKeySpki,
      registeredIp: "203.0.113.10",
      ipFamily: "IPv4",
      status: BillingDeviceStatus.ACTIVE,
    });

    const blocked = await startTimeTrackingAction({
      contractId,
      deviceNonce: nonce,
      deviceSignature: sig,
    });
    expect(blocked.success).toBe(false);
    expect(blocked.securityCode).toBe("IP_VERIFICATION_REQUIRED");
    expect(blocked.error).toContain("Network verification required");

    // Request OTP
    (prisma.user.findUnique as any).mockResolvedValue({
      id: freelancerId,
      email: "nikhil@example.com",
      name: "Nikhil",
      emailVerified: new Date(),
    });
    (sendEmail as any).mockResolvedValue({ success: true, messageId: "m1" });
    let storedHash = "";
    (prisma.billingDeviceVerification.create as any).mockImplementation(async ({ data }: any) => {
      storedHash = data.otpHash;
      return { id: "ver-1", ...data };
    });

    const otpReq = await requestBillingVerificationOtpAction({
      verificationType: "IP_CHANGE",
    });
    expect(otpReq.success).toBe(true);
    expect(storedHash).toHaveLength(64);

    // Wrong OTP rejected
    (prisma.billingDeviceVerification.findFirst as any).mockResolvedValue({
      id: "ver-1",
      freelancerId,
      verificationType: BillingVerificationType.IP_CHANGE,
      otpHash: sha256Hex("654321"),
      targetIp: "2001:0db8:0000:0000:0000:0000:0000:0099",
      expiresAt: new Date(Date.now() + 60_000),
      attempts: 0,
      verifiedAt: null,
    });
    const wrongOtpRes = await verifyIpChangeOtpAction({
      otp: "000000",
      nonce,
      signature: sig,
    });
    expect(wrongOtpRes.success).toBe(false);
    expect(prisma.billingDeviceVerification.update).toHaveBeenCalled();

    // Expired OTP rejected
    (prisma.billingDeviceVerification.findFirst as any).mockResolvedValue({
      id: "ver-1",
      freelancerId,
      verificationType: BillingVerificationType.IP_CHANGE,
      otpHash: sha256Hex("654321"),
      targetIp: "2001:0db8:0000:0000:0000:0000:0000:0099",
      expiresAt: new Date(Date.now() - 1000),
      attempts: 0,
      verifiedAt: null,
    });
    const expiredRes = await verifyIpChangeOtpAction({
      otp: "654321",
      nonce,
      signature: sig,
    });
    expect(expiredRes.success).toBe(false);
    expect(expiredRes.error).toContain("expired");

    // Changed IP after OTP issuance rejected
    (prisma.billingDeviceVerification.findFirst as any).mockResolvedValue({
      id: "ver-1",
      freelancerId,
      verificationType: BillingVerificationType.IP_CHANGE,
      otpHash: sha256Hex("654321"),
      targetIp: "198.51.100.55",
      expiresAt: new Date(Date.now() + 60_000),
      attempts: 0,
      verifiedAt: null,
    });
    const changedTargetIpRes = await verifyIpChangeOtpAction({
      otp: "654321",
      nonce,
      signature: sig,
    });
    expect(changedTargetIpRes.success).toBe(false);
    expect(changedTargetIpRes.error).toContain("network IP changed");

    // Correct OTP + matching targetIp succeeds & updates IP atomically
    (prisma.billingDeviceVerification.findFirst as any).mockResolvedValue({
      id: "ver-1",
      freelancerId,
      verificationType: BillingVerificationType.IP_CHANGE,
      otpHash: sha256Hex("654321"),
      targetIp: "2001:0db8:0000:0000:0000:0000:0000:0099",
      expiresAt: new Date(Date.now() + 60_000),
      attempts: 0,
      verifiedAt: null,
    });
    (prisma.billingDeviceVerification.updateMany as any).mockResolvedValue({ count: 1 });

    const okRes = await verifyIpChangeOtpAction({
      otp: "654321",
      nonce,
      signature: sig,
    });
    expect(okRes.success).toBe(true);
    expect(prisma.registeredBillingDevice.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "dev-1" },
        data: expect.objectContaining({
          registeredIp: "2001:0db8:0000:0000:0000:0000:0000:0099",
          ipFamily: "IPv6",
        }),
      })
    );

    // Replayed OTP rejected
    (prisma.billingDeviceVerification.updateMany as any).mockResolvedValue({ count: 0 });
    const replayRes = await verifyIpChangeOtpAction({
      otp: "654321",
      nonce,
      signature: sig,
    });
    expect(replayRes.success).toBe(false);
  });

  it("Scenarios C, D, E: blocks different device (same or different IP) and missing browser key / direct unverified API call", async () => {
    const registeredDevice = await createEcdsaKeyPair();
    const attackerDevice = await createEcdsaKeyPair();
    const nonce = "nonce-attacker-1234567890";
    const attackerSig = await signPayload(
      attackerDevice.privateKey,
      nonce,
      "BILLING_ACTION",
      freelancerId
    );

    (prisma.registeredBillingDevice.findFirst as any).mockResolvedValue({
      id: "dev-1",
      publicKey: registeredDevice.publicKeySpki,
      registeredIp: "203.0.113.10", // Same IP as attacker!
      ipFamily: "IPv4",
      status: BillingDeviceStatus.ACTIVE,
    });

    // Scenario C: Different device + same IP
    const sameIpAttack = await startTimeTrackingAction({
      contractId,
      deviceNonce: nonce,
      deviceSignature: attackerSig,
    });
    expect(sameIpAttack.success).toBe(false);
    expect(sameIpAttack.securityCode).toBe("UNRECOGNIZED_DEVICE");
    expect(sameIpAttack.error).toContain("Billing restricted");

    // Scenario D: Different device + different IP
    mockRequestHeaders = new Map([["x-vercel-forwarded-for", "198.51.100.77"]]);
    const diffIpAttack = await startTimeTrackingAction({
      contractId,
      deviceNonce: nonce,
      deviceSignature: attackerSig,
    });
    expect(diffIpAttack.success).toBe(false);
    expect(diffIpAttack.securityCode).toBe("UNRECOGNIZED_DEVICE");

    // Scenario E / Direct API without device proof
    const noProofRes = await startTimeTrackingAction({ contractId });
    expect(noProofRes.success).toBe(false);
    expect(noProofRes.securityCode).toBe("UNRECOGNIZED_DEVICE");

    // Unregistered account
    (prisma.registeredBillingDevice.findFirst as any).mockResolvedValue(null);
    const noDeviceRes = await startTimeTrackingAction({ contractId });
    expect(noDeviceRes.success).toBe(false);
    expect(noDeviceRes.securityCode).toBe("DEVICE_NOT_REGISTERED");
  });

  it("prevents simultaneous registration from creating two active devices and supports atomic device replacement", async () => {
    const dev1 = await createEcdsaKeyPair();
    const dev2 = await createEcdsaKeyPair();
    const nonce1 = "nonce-reg-1-1234567890";
    const sig1 = await signPayload(dev1.privateKey, nonce1, "DEVICE_REGISTRATION", freelancerId);

    // Already an active device
    (prisma.registeredBillingDevice.findFirst as any).mockResolvedValue({ id: "dev-1" });
    const dupReg = await registerBillingDeviceAction({
      publicKeySpki: dev1.publicKeySpki,
      deviceLabel: "PC 2",
      nonce: nonce1,
      signature: sig1,
    });
    expect(dupReg.success).toBe(false);
    expect(dupReg.error).toContain("already registered");

    // Atomic replacement revokes old device and registers new one
    const nonce2 = "nonce-rep-2-1234567890";
    const sig2 = await signPayload(dev2.privateKey, nonce2, "DEVICE_REPLACEMENT", freelancerId);
    (prisma.billingDeviceVerification.findFirst as any).mockResolvedValue({
      id: "ver-rep-1",
      freelancerId,
      verificationType: BillingVerificationType.DEVICE_REPLACEMENT,
      otpHash: sha256Hex("987654"),
      expiresAt: new Date(Date.now() + 60_000),
      attempts: 0,
      verifiedAt: null,
    });
    (prisma.billingDeviceVerification.updateMany as any).mockResolvedValue({ count: 1 });
    (prisma.registeredBillingDevice.findMany as any).mockResolvedValue([
      { id: "dev-1", registeredIp: "203.0.113.10", deviceLabel: "PC 1" },
    ]);
    (prisma.registeredBillingDevice.create as any).mockResolvedValue({
      id: "dev-2",
      deviceLabel: "PC 2",
      status: BillingDeviceStatus.ACTIVE,
      registeredIp: "203.0.113.10",
      ipFamily: "IPv4",
      publicKeyFingerprint: "abcd1234abcd1234",
      registeredAt: new Date(),
      lastVerifiedAt: new Date(),
      lastSeenAt: new Date(),
    });

    const repRes = await replaceBillingDeviceAction({
      otp: "987654",
      newPublicKeySpki: dev2.publicKeySpki,
      newDeviceLabel: "PC 2",
      nonce: nonce2,
      signature: sig2,
    });
    expect(repRes.success).toBe(true);
    expect(prisma.registeredBillingDevice.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "dev-1" },
        data: expect.objectContaining({
          status: BillingDeviceStatus.REVOKED,
          activeKey: "revoked:dev-1",
        }),
      })
    );
  });

  it("allows safely stopping an existing active timer even if IP changed or storage was cleared", async () => {
    (prisma.timeEntry.findUnique as any).mockResolvedValue({
      id: timeEntryId,
      freelancerId,
      contractId,
      status: TimeTrackingStatus.RECORDING,
      startTime: new Date(Date.now() - 3600_000),
      pausedAt: null,
      totalPausedSeconds: 0,
      hourlyRate: 40,
    });
    (prisma.timeEntry.update as any).mockResolvedValue({
      id: timeEntryId,
      status: TimeTrackingStatus.STOPPED,
      durationSeconds: 3600,
      billableAmount: 40,
    });

    const stopRes = await stopTimeTrackingAction({ timeEntryId });
    expect(stopRes.success).toBe(true);
    expect(stopRes.billableAmount).toBe(40);
  });

  it("rejects replayed cryptographic challenge nonces", async () => {
    const dev = await createEcdsaKeyPair();
    const nonce = "nonce-replay-1234567890";
    const sig = await signPayload(dev.privateKey, nonce, "BILLING_ACTION", freelancerId);

    (prisma.registeredBillingDevice.findFirst as any).mockResolvedValue({
      id: "dev-1",
      publicKey: dev.publicKeySpki,
      registeredIp: "203.0.113.10",
      ipFamily: "IPv4",
      status: BillingDeviceStatus.ACTIVE,
    });
    // Simulate challenge already consumed (count: 0)
    (prisma.billingDeviceChallenge.updateMany as any).mockResolvedValue({ count: 0 });

    const res = await startTimeTrackingAction({
      contractId,
      deviceNonce: nonce,
      deviceSignature: sig,
    });
    expect(res.success).toBe(false);
    expect(res.securityCode).toBe("UNRECOGNIZED_DEVICE");
  });

  it("requires BOTH registered device signature AND valid OTP for IP-change verification and enforces attempt limits", async () => {
    const registeredDevice = await createEcdsaKeyPair();
    const attackerDevice = await createEcdsaKeyPair();
    const nonce = "nonce-otp-sig-1234567890";
    const attackerSig = await signPayload(
      attackerDevice.privateKey,
      nonce,
      "BILLING_ACTION",
      freelancerId
    );
    const validSig = await signPayload(
      registeredDevice.privateKey,
      nonce,
      "BILLING_ACTION",
      freelancerId
    );

    (prisma.registeredBillingDevice.findFirst as any).mockResolvedValue({
      id: "dev-1",
      publicKey: registeredDevice.publicKeySpki,
      registeredIp: "203.0.113.10",
      ipFamily: "IPv4",
      status: BillingDeviceStatus.ACTIVE,
    });

    // Even with the exact right OTP, an attacker device signature must be rejected
    (prisma.billingDeviceVerification.findFirst as any).mockResolvedValue({
      id: "ver-1",
      freelancerId,
      verificationType: BillingVerificationType.IP_CHANGE,
      otpHash: sha256Hex("654321"),
      targetIp: "203.0.113.10",
      expiresAt: new Date(Date.now() + 60_000),
      attempts: 0,
      verifiedAt: null,
    });

    const wrongSigRes = await verifyIpChangeOtpAction({
      otp: "654321",
      nonce,
      signature: attackerSig,
    });
    expect(wrongSigRes.success).toBe(false);
    expect(wrongSigRes.error).toContain("signature verification failed");

    // Max attempts exceeded (5) must reject even with valid device signature & OTP
    (prisma.billingDeviceVerification.findFirst as any).mockResolvedValue({
      id: "ver-1",
      freelancerId,
      verificationType: BillingVerificationType.IP_CHANGE,
      otpHash: sha256Hex("654321"),
      targetIp: "203.0.113.10",
      expiresAt: new Date(Date.now() + 60_000),
      attempts: 5,
      verifiedAt: null,
    });
    const maxAttemptsRes = await verifyIpChangeOtpAction({
      otp: "654321",
      nonce,
      signature: validSig,
    });
    expect(maxAttemptsRes.success).toBe(false);
    expect(maxAttemptsRes.error).toContain("Maximum verification attempts");
  });

  it("blocks resumeTimeTrackingAction and recordWorkSnapshotAction on unrecognized device/IP change, while allowing pauseTimeTrackingAction", async () => {
    const registeredDevice = await createEcdsaKeyPair();
    const attackerDevice = await createEcdsaKeyPair();
    const nonce = "nonce-resume-snap-1234567890";
    const attackerSig = await signPayload(
      attackerDevice.privateKey,
      nonce,
      "BILLING_ACTION",
      freelancerId
    );
    const validSig = await signPayload(
      registeredDevice.privateKey,
      nonce,
      "BILLING_ACTION",
      freelancerId
    );

    (prisma.registeredBillingDevice.findFirst as any).mockResolvedValue({
      id: "dev-1",
      publicKey: registeredDevice.publicKeySpki,
      registeredIp: "203.0.113.10",
      ipFamily: "IPv4",
      status: BillingDeviceStatus.ACTIVE,
    });

    // Unrecognized device blocked on resume & snapshot
    const resumeBlocked = await resumeTimeTrackingAction({
      timeEntryId,
      deviceNonce: nonce,
      deviceSignature: attackerSig,
    });
    expect(resumeBlocked.success).toBe(false);
    expect(resumeBlocked.securityCode).toBe("UNRECOGNIZED_DEVICE");

    const snapBlocked = await recordWorkSnapshotAction({
      timeEntryId,
      keystrokes: 10,
      mouseEvents: 10,
      deviceNonce: nonce,
      deviceSignature: attackerSig,
    });
    expect(snapBlocked.success).toBe(false);
    expect(snapBlocked.securityCode).toBe("UNRECOGNIZED_DEVICE");

    // Changed IP blocked on resume & snapshot
    mockRequestHeaders = new Map([["x-vercel-forwarded-for", "198.51.100.88"]]);
    const resumeIpBlocked = await resumeTimeTrackingAction({
      timeEntryId,
      deviceNonce: nonce,
      deviceSignature: validSig,
    });
    expect(resumeIpBlocked.success).toBe(false);
    expect(resumeIpBlocked.securityCode).toBe("IP_VERIFICATION_REQUIRED");

    const snapIpBlocked = await recordWorkSnapshotAction({
      timeEntryId,
      keystrokes: 10,
      mouseEvents: 10,
      deviceNonce: nonce,
      deviceSignature: validSig,
    });
    expect(snapIpBlocked.success).toBe(false);
    expect(snapIpBlocked.securityCode).toBe("IP_VERIFICATION_REQUIRED");

    // Pausing an already-running timer still works safely
    (prisma.timeEntry.findUnique as any).mockResolvedValue({
      id: timeEntryId,
      freelancerId,
      contractId,
      status: TimeTrackingStatus.RECORDING,
    });
    (prisma.timeEntry.update as any).mockResolvedValue({
      id: timeEntryId,
      status: TimeTrackingStatus.PAUSED,
    });
    const pauseRes = await pauseTimeTrackingAction({ timeEntryId });
    expect(pauseRes.success).toBe(true);
    expect(pauseRes.status).toBe(TimeTrackingStatus.PAUSED);
  });

  it("rejects unauthorized roles (e.g. CLIENT) on resumeTimeTrackingAction and recordWorkSnapshotAction", async () => {
    (verifyUserForAction as any).mockResolvedValueOnce({
      success: false,
      error: "Unauthorized: Only freelancer accounts can resume time tracking.",
    });
    const resumeClientRes = await resumeTimeTrackingAction({ timeEntryId });
    expect(resumeClientRes.success).toBe(false);
    expect(resumeClientRes.error).toContain("Only freelancer accounts");

    (verifyUserForAction as any).mockResolvedValueOnce({
      success: false,
      error: "Unauthorized: Only freelancer accounts can record work snapshots.",
    });
    const snapClientRes = await recordWorkSnapshotAction({
      timeEntryId,
      keystrokes: 5,
      mouseEvents: 5,
    });
    expect(snapClientRes.success).toBe(false);
    expect(snapClientRes.error).toContain("Only freelancer accounts");
  });
});
