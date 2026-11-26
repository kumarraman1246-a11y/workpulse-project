"use client";

import { useState, useEffect, useCallback, useTransition } from "react";
import {
  getBillingDeviceStatusAction,
  issueBillingChallengeAction,
  registerBillingDeviceAction,
  requestBillingVerificationOtpAction,
  verifyIpChangeOtpAction,
  replaceBillingDeviceAction,
  type BillingDeviceSummaryDto,
  type BillingAuditLogSummaryDto,
} from "@/lib/actions/billing-device";
import {
  clearPendingReplacementKey,
  generateAndStoreDeviceKeyPair,
  generateAndStorePendingReplacementKeyPair,
  getExistingDeviceKeyInfo,
  getFriendlyDeviceLabel,
  promotePendingReplacementKey,
  signBillingChallenge,
  signWithPendingReplacementKey,
} from "@/lib/billing-device/client-crypto";
import { formatDate } from "@/lib/utils";

export function BillingDeviceSecuritySection() {
  const [device, setDevice] = useState<BillingDeviceSummaryDto | null>(null);
  const [currentMaskedIp, setCurrentMaskedIp] = useState<string>("");
  const [currentIpFamily, setCurrentIpFamily] = useState<"IPv4" | "IPv6">("IPv4");
  const [auditLogs, setAuditLogs] = useState<BillingAuditLogSummaryDto[]>([]);
  const [hasLocalKey, setHasLocalKey] = useState<boolean>(false);
  const [cryptoAvailable, setCryptoAvailable] = useState<boolean>(true);
  const [isLoading, setIsLoading] = useState(true);

  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  // Verification modal / inline state for IP_CHANGE or DEVICE_REPLACEMENT
  const [activeFlow, setActiveFlow] = useState<null | "IP_CHANGE" | "DEVICE_REPLACEMENT">(null);
  const [otpSent, setOtpSent] = useState(false);
  const [otpInput, setOtpInput] = useState("");
  const [customDeviceLabel, setCustomDeviceLabel] = useState("");

  const loadStatus = useCallback(async () => {
    try {
      const [statusRes, keyInfo] = await Promise.all([
        getBillingDeviceStatusAction(),
        getExistingDeviceKeyInfo(),
      ]);

      setCryptoAvailable(keyInfo.available);
      setHasLocalKey(keyInfo.hasKey);

      if (statusRes.success) {
        setDevice(statusRes.device ?? null);
        setCurrentMaskedIp(statusRes.currentMaskedIp || "");
        setCurrentIpFamily(statusRes.currentIpFamily || "IPv4");
        setAuditLogs(statusRes.auditLogs || []);
      } else if (statusRes.error) {
        setErrorMsg(statusRes.error);
      }
    } catch {
      setErrorMsg("Unable to load billing device security status.");
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    loadStatus();
    setCustomDeviceLabel(getFriendlyDeviceLabel());
  }, [loadStatus]);

  const handleRegisterInitialDevice = () => {
    setErrorMsg(null);
    setSuccessMsg(null);

    startTransition(async () => {
      try {
        const { publicKeySpkiBase64 } = await generateAndStoreDeviceKeyPair();
        const challenge = await issueBillingChallengeAction("DEVICE_REGISTRATION");
        if (!challenge.success || !challenge.nonce || !challenge.freelancerId) {
          setErrorMsg(challenge.error || "Failed to initialize security challenge.");
          return;
        }

        const signed = await signBillingChallenge(
          challenge.nonce,
          "DEVICE_REGISTRATION",
          challenge.freelancerId
        );
        if (!signed) {
          setErrorMsg("Browser cryptographic signing failed.");
          return;
        }

        const res = await registerBillingDeviceAction({
          publicKeySpki: publicKeySpkiBase64,
          deviceLabel: customDeviceLabel.trim() || getFriendlyDeviceLabel(),
          nonce: challenge.nonce,
          signature: signed.signatureBase64,
        });

        if (!res.success) {
          setErrorMsg(res.error || "Device registration failed.");
          return;
        }

        setSuccessMsg("This device is now registered as your single active billing device.");
        await loadStatus();
      } catch (err) {
        setErrorMsg(
          err instanceof Error ? err.message : "Failed to register billing device."
        );
      }
    });
  };

  const handleSendOtp = (type: "IP_CHANGE" | "DEVICE_REPLACEMENT") => {
    setErrorMsg(null);
    setSuccessMsg(null);
    setActiveFlow(type);

    startTransition(async () => {
      const res = await requestBillingVerificationOtpAction({
        verificationType: type,
      });

      if (!res.success) {
        setErrorMsg(res.error || "Failed to send verification code.");
        return;
      }

      setOtpSent(true);
      setOtpInput("");
      setSuccessMsg(res.message || "Verification code sent to your email.");
    });
  };

  const handleVerifyIpChange = (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setSuccessMsg(null);

    startTransition(async () => {
      try {
        const challenge = await issueBillingChallengeAction("BILLING_ACTION");
        if (!challenge.success || !challenge.nonce || !challenge.freelancerId) {
          setErrorMsg(challenge.error || "Failed to issue device challenge.");
          return;
        }

        const signed = await signBillingChallenge(
          challenge.nonce,
          "BILLING_ACTION",
          challenge.freelancerId
        );
        if (!signed) {
          setErrorMsg(
            "Registered device key not found in this browser. Use 'Replace Registered Device' instead."
          );
          return;
        }

        const res = await verifyIpChangeOtpAction({
          otp: otpInput.trim(),
          nonce: challenge.nonce,
          signature: signed.signatureBase64,
        });

        if (!res.success) {
          setErrorMsg(res.error || "Network verification failed.");
          return;
        }

        setActiveFlow(null);
        setOtpSent(false);
        setOtpInput("");
        setSuccessMsg("Network IP verified and updated. Hourly billing is active again.");
        await loadStatus();
      } catch {
        setErrorMsg("Failed to complete network verification.");
      }
    });
  };

  const handleReplaceDevice = (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setSuccessMsg(null);

    startTransition(async () => {
      try {
        const { publicKeySpkiBase64 } = await generateAndStorePendingReplacementKeyPair();
        const challenge = await issueBillingChallengeAction("DEVICE_REPLACEMENT");
        if (!challenge.success || !challenge.nonce || !challenge.freelancerId) {
          await clearPendingReplacementKey();
          setErrorMsg(challenge.error || "Failed to issue replacement challenge.");
          return;
        }

        const signed = await signWithPendingReplacementKey(
          challenge.nonce,
          "DEVICE_REPLACEMENT",
          challenge.freelancerId
        );
        if (!signed) {
          await clearPendingReplacementKey();
          setErrorMsg("Failed to sign replacement proof with this browser.");
          return;
        }

        const res = await replaceBillingDeviceAction({
          otp: otpInput.trim(),
          newPublicKeySpki: publicKeySpkiBase64,
          newDeviceLabel: customDeviceLabel.trim() || getFriendlyDeviceLabel(),
          nonce: challenge.nonce,
          signature: signed.signatureBase64,
        });

        if (!res.success) {
          await clearPendingReplacementKey();
          setErrorMsg(res.error || "Device replacement failed.");
          return;
        }

        await promotePendingReplacementKey();
        setActiveFlow(null);
        setOtpSent(false);
        setOtpInput("");
        setSuccessMsg(
          "Registered billing device replaced. Your previous device has been revoked."
        );
        await loadStatus();
      } catch (err) {
        await clearPendingReplacementKey();
        setErrorMsg(
          err instanceof Error ? err.message : "Failed to replace billing device."
        );
      }
    });
  };

  return (
    <section
      id="billing-device-security"
      className="rounded-3xl border border-zinc-200/90 bg-white p-6 sm:p-8 shadow-sm dark:border-zinc-800 dark:bg-zinc-900/90 space-y-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-zinc-100 dark:border-zinc-800 pb-4">
        <div>
          <div className="flex items-center gap-2">
            <span className="inline-flex h-8 w-8 items-center justify-center rounded-xl bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300 text-sm">
              🛡️
            </span>
            <h2 className="text-lg font-extrabold tracking-tight text-zinc-950 dark:text-white">
              Billing Device Security
            </h2>
          </div>
          <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
            Hourly billing is restricted to one cryptographically verified device and approved public IP at a time.
          </p>
        </div>

        {device && (
          <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-100 px-3 py-1 text-[11px] font-bold text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
            {device.status}
          </span>
        )}
      </div>

      {!cryptoAvailable && (
        <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4 text-xs text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-300">
          Browser cryptographic storage (Web Crypto / IndexedDB) is unavailable in this session. Private browsing or disabled site storage prevents billing device registration.
        </div>
      )}

      {errorMsg && (
        <div className="rounded-2xl border border-rose-200 bg-rose-50 p-3.5 text-xs font-semibold text-rose-800 dark:border-rose-900/50 dark:bg-rose-950/40 dark:text-rose-300">
          ⚠️ {errorMsg}
        </div>
      )}

      {successMsg && (
        <div className="rounded-2xl border border-emerald-200 bg-emerald-50 p-3.5 text-xs font-semibold text-emerald-800 dark:border-emerald-900/50 dark:bg-emerald-950/40 dark:text-emerald-300">
          ✅ {successMsg}
        </div>
      )}

      {isLoading ? (
        <div className="py-6 text-xs text-zinc-500 animate-pulse">
          Checking billing device status...
        </div>
      ) : !device ? (
        <div className="rounded-2xl border border-zinc-200 bg-zinc-50/70 p-5 dark:border-zinc-800 dark:bg-zinc-950/40 space-y-4">
          <div>
            <h3 className="text-sm font-bold text-zinc-900 dark:text-white">
              No Billing Device Registered
            </h3>
            <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
              Register this browser/PC to enable hourly time tracking and screenshot capture. Current network: <span className="font-mono font-semibold">{currentMaskedIp}</span> ({currentIpFamily}).
            </p>
          </div>

          <div className="flex flex-col sm:flex-row gap-3 items-stretch sm:items-end">
            <div className="flex-1">
              <label
                htmlFor="billingDeviceLabel"
                className="block text-[11px] font-semibold text-zinc-600 dark:text-zinc-400 mb-1"
              >
                Device Name
              </label>
              <input
                id="billingDeviceLabel"
                type="text"
                value={customDeviceLabel}
                onChange={(e) => setCustomDeviceLabel(e.target.value)}
                maxLength={80}
                className="w-full rounded-xl border border-zinc-300 bg-white px-3 py-2 text-xs text-zinc-900 dark:border-zinc-700 dark:bg-zinc-900 dark:text-white"
              />
            </div>
            <button
              type="button"
              disabled={isPending || !cryptoAvailable}
              onClick={handleRegisterInitialDevice}
              className="rounded-xl bg-emerald-600 px-4 py-2 text-xs font-bold text-white shadow-xs hover:bg-emerald-500 disabled:opacity-50 transition"
            >
              {isPending ? "Registering..." : "Register This Device for Billing"}
            </button>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {/* Registered Device Metadata */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="rounded-2xl border border-zinc-200/80 bg-zinc-50/70 p-3.5 dark:border-zinc-800 dark:bg-zinc-950/40">
              <p className="text-[10px] font-bold uppercase tracking-wider text-zinc-400">
                Registered Device
              </p>
              <p className="mt-1 text-xs font-bold text-zinc-900 dark:text-white truncate">
                {device.deviceLabel}
              </p>
              <p className="mt-0.5 text-[10px] font-mono text-zinc-500">
                Key: {device.publicKeyFingerprint}...
              </p>
            </div>

            <div className="rounded-2xl border border-zinc-200/80 bg-zinc-50/70 p-3.5 dark:border-zinc-800 dark:bg-zinc-950/40">
              <p className="text-[10px] font-bold uppercase tracking-wider text-zinc-400">
                Registered IP ({device.ipFamily})
              </p>
              <p className="mt-1 text-xs font-mono font-bold text-zinc-900 dark:text-white">
                {device.maskedIp}
              </p>
              <p className="mt-0.5 text-[10px] text-zinc-500">
                {device.ipMatchesCurrentRequest ? "Matches current network" : "Different network detected"}
              </p>
            </div>

            <div className="rounded-2xl border border-zinc-200/80 bg-zinc-50/70 p-3.5 dark:border-zinc-800 dark:bg-zinc-950/40">
              <p className="text-[10px] font-bold uppercase tracking-wider text-zinc-400">
                Registered Date
              </p>
              <p className="mt-1 text-xs font-semibold text-zinc-900 dark:text-white" suppressHydrationWarning>
                {formatDate(device.registeredAt)}
              </p>
            </div>

            <div className="rounded-2xl border border-zinc-200/80 bg-zinc-50/70 p-3.5 dark:border-zinc-800 dark:bg-zinc-950/40">
              <p className="text-[10px] font-bold uppercase tracking-wider text-zinc-400">
                Last Verified
              </p>
              <p className="mt-1 text-xs font-semibold text-zinc-900 dark:text-white" suppressHydrationWarning>
                {formatDate(device.lastVerifiedAt)}
              </p>
            </div>
          </div>

          {/* Scenario C/D/E warning if local private key is absent in this browser */}
          {!hasLocalKey && (
            <div className="rounded-2xl border border-rose-200 bg-rose-50/80 p-4 dark:border-rose-900/50 dark:bg-rose-950/30 space-y-2">
              <p className="text-xs font-extrabold text-rose-900 dark:text-rose-200">
                Billing restricted
              </p>
              <p className="text-xs text-rose-800 dark:text-rose-300">
                This device is not registered for hourly billing on your account. Please use your registered device or complete secure device verification.
              </p>
            </div>
          )}

          {/* Scenario B warning if registered device key is present, but IP changed */}
          {hasLocalKey && !device.ipMatchesCurrentRequest && (
            <div className="rounded-2xl border border-amber-200 bg-amber-50/80 p-4 dark:border-amber-900/50 dark:bg-amber-950/30 space-y-3">
              <div>
                <p className="text-xs font-extrabold text-amber-900 dark:text-amber-200">
                  Network verification required
                </p>
                <p className="text-xs text-amber-800 dark:text-amber-300 mt-0.5">
                  Your registered device is being used from a different network ({currentMaskedIp}). Verify your account to continue hourly billing.
                </p>
              </div>
              {activeFlow !== "IP_CHANGE" && (
                <button
                  type="button"
                  disabled={isPending}
                  onClick={() => handleSendOtp("IP_CHANGE")}
                  className="rounded-xl bg-amber-600 px-3.5 py-2 text-xs font-bold text-white hover:bg-amber-500 disabled:opacity-50 transition"
                >
                  {isPending ? "Sending Code..." : "Verify Network via Email Code"}
                </button>
              )}
            </div>
          )}

          {/* Action button to start Device Replacement */}
          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
              Switching to a new PC or cleared browser storage? Replacing revokes your previous billing device.
            </p>
            <button
              type="button"
              disabled={isPending || !cryptoAvailable}
              onClick={() => handleSendOtp("DEVICE_REPLACEMENT")}
              className="rounded-xl border border-zinc-300 bg-white px-3.5 py-2 text-xs font-bold text-zinc-800 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 transition disabled:opacity-50"
            >
              Change / Replace Billing Device
            </button>
          </div>

          {/* OTP Verification Form (IP_CHANGE or DEVICE_REPLACEMENT) */}
          {activeFlow && otpSent && (
            <form
              onSubmit={
                activeFlow === "IP_CHANGE" ? handleVerifyIpChange : handleReplaceDevice
              }
              className="rounded-2xl border border-emerald-200 bg-emerald-50/40 p-4 dark:border-emerald-900/50 dark:bg-emerald-950/20 space-y-3"
            >
              <p className="text-xs font-bold text-zinc-900 dark:text-white">
                {activeFlow === "IP_CHANGE"
                  ? "Enter 6-Digit Network Verification Code"
                  : "Enter 6-Digit Device Replacement Code"}
              </p>

              {activeFlow === "DEVICE_REPLACEMENT" && (
                <div>
                  <label
                    htmlFor="replaceDeviceLabel"
                    className="block text-[11px] font-semibold text-zinc-600 dark:text-zinc-400 mb-1"
                  >
                    New Device Name
                  </label>
                  <input
                    id="replaceDeviceLabel"
                    type="text"
                    value={customDeviceLabel}
                    onChange={(e) => setCustomDeviceLabel(e.target.value)}
                    maxLength={80}
                    required
                    className="w-full sm:w-80 rounded-xl border border-zinc-300 bg-white px-3 py-2 text-xs text-zinc-900 dark:border-zinc-700 dark:bg-zinc-900 dark:text-white"
                  />
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  inputMode="numeric"
                  pattern="\d{6}"
                  maxLength={6}
                  required
                  value={otpInput}
                  onChange={(e) => setOtpInput(e.target.value.replace(/\D/g, ""))}
                  placeholder="6-digit code"
                  className="w-40 rounded-xl border border-zinc-300 bg-white px-3 py-2 text-xs font-mono tracking-widest text-zinc-900 dark:border-zinc-700 dark:bg-zinc-900 dark:text-white"
                />
                <button
                  type="submit"
                  disabled={isPending || otpInput.length !== 6}
                  className="rounded-xl bg-emerald-600 px-4 py-2 text-xs font-bold text-white hover:bg-emerald-500 disabled:opacity-50 transition"
                >
                  {isPending
                    ? "Verifying..."
                    : activeFlow === "IP_CHANGE"
                    ? "Verify Network"
                    : "Confirm Device Replacement"}
                </button>
                <button
                  type="button"
                  disabled={isPending}
                  onClick={() => handleSendOtp(activeFlow)}
                  className="rounded-xl border border-zinc-200 px-3 py-2 text-xs font-semibold text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300"
                >
                  Resend Code
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setActiveFlow(null);
                    setOtpSent(false);
                    setOtpInput("");
                  }}
                  className="text-xs font-semibold text-zinc-500 hover:text-zinc-800 px-2"
                >
                  Cancel
                </button>
              </div>
            </form>
          )}
        </div>
      )}

      {/* Recent Security Audit History */}
      {auditLogs.length > 0 && (
        <div className="pt-3 border-t border-zinc-100 dark:border-zinc-800">
          <p className="text-[11px] font-bold uppercase tracking-wider text-zinc-400 mb-2">
            Recent Billing Security Events
          </p>
          <div className="space-y-1.5 max-h-44 overflow-y-auto pr-1">
            {auditLogs.map((log) => (
              <div
                key={log.id}
                className="flex items-center justify-between gap-2 text-[11px] rounded-xl bg-zinc-50 dark:bg-zinc-950/40 px-3 py-1.5 border border-zinc-100 dark:border-zinc-800/70"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span>{log.success ? "🟢" : "🔴"}</span>
                  <span className="font-semibold text-zinc-800 dark:text-zinc-200 truncate">
                    {log.eventType.replace(/_/g, " ")}
                  </span>
                  {log.currentMaskedIp && (
                    <span className="font-mono text-zinc-500 hidden sm:inline">
                      ({log.currentMaskedIp})
                    </span>
                  )}
                </div>
                <span className="text-zinc-400 shrink-0" suppressHydrationWarning>
                  {formatDate(log.createdAt)}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
