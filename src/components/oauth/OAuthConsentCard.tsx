"use client";

import { useState } from "react";
import { AiConnectorProvider } from "@prisma/client";

interface OAuthConsentCardProps {
  consentToken: string;
  clientName: string;
  clientId: string;
  verifiedProvider: AiConnectorProvider;
  scopes: string[];
  userEmail: string;
}

const SCOPE_LABELS: Record<string, string> = {
  "mcp:profile:read": "Read your freelancer profile, skills, hourly rate, and contract summaries",
  "mcp:jobs:read": "Search open marketplace jobs and analyze job-to-profile fit",
  "mcp:proposals:read": "Read your submitted proposals, interview invitations, and application stats",
};

const PROVIDER_BADGE: Record<AiConnectorProvider, { label: string; style: string }> = {
  [AiConnectorProvider.CHATGPT]: {
    label: "Verified ChatGPT Connector",
    style: "bg-emerald-100 text-emerald-800 border-emerald-200",
  },
  [AiConnectorProvider.CLAUDE]: {
    label: "Verified Claude Connector",
    style: "bg-amber-100 text-amber-800 border-amber-200",
  },
  [AiConnectorProvider.CUSTOM_MCP]: {
    label: "Custom MCP Client (Unverified Provider)",
    style: "bg-zinc-100 text-zinc-700 border-zinc-300",
  },
};

export function OAuthConsentCard({
  consentToken,
  clientName,
  clientId,
  verifiedProvider,
  scopes,
  userEmail,
}: OAuthConsentCardProps) {
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const badge = PROVIDER_BADGE[verifiedProvider];

  async function handleDecision(decision: "approve" | "deny") {
    setIsSubmitting(true);
    setError(null);
    try {
      const res = await fetch("/api/oauth/consent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ consentToken, decision }),
      });
      const data = (await res.json()) as {
        success?: boolean;
        redirectTo?: string;
        error?: string;
      };
      if (!res.ok || !data.redirectTo) {
        setError(data.error || "Unable to complete authorization.");
        setIsSubmitting(false);
        return;
      }
      window.location.assign(data.redirectTo);
    } catch {
      setError("Network error while submitting consent.");
      setIsSubmitting(false);
    }
  }

  return (
    <div className="w-full max-w-lg rounded-3xl border border-zinc-200 bg-white p-6 sm:p-8 shadow-sm dark:border-zinc-800 dark:bg-zinc-900 space-y-6">
      <div className="space-y-2">
        <span
          className={`inline-flex items-center rounded-full border px-3 py-1 text-[11px] font-bold ${badge.style}`}
        >
          {badge.label}
        </span>
        <h1 className="text-xl font-extrabold tracking-tight text-zinc-950 dark:text-white">
          Authorize {clientName}
        </h1>
        <p className="text-xs text-zinc-500 dark:text-zinc-400">
          Signed in as <strong className="text-zinc-800 dark:text-zinc-200">{userEmail}</strong>
        </p>
        <p className="text-[11px] font-mono text-zinc-400 break-all">
          Client ID: {clientId}
        </p>
      </div>

      <div className="rounded-2xl border border-zinc-200 bg-zinc-50/70 p-4 dark:border-zinc-800 dark:bg-zinc-950/40 space-y-2.5">
        <p className="text-xs font-bold text-zinc-800 dark:text-zinc-200">
          Requested Read-Only Permissions:
        </p>
        <ul className="space-y-2">
          {scopes.map((scope) => (
            <li
              key={scope}
              className="flex items-start gap-2 text-xs text-zinc-700 dark:text-zinc-300"
            >
              <span className="mt-0.5 text-emerald-600 font-bold">✓</span>
              <div>
                <p className="font-semibold">{SCOPE_LABELS[scope] || scope}</p>
                <p className="text-[10px] font-mono text-zinc-400">{scope}</p>
              </div>
            </li>
          ))}
        </ul>
      </div>

      <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
        This connection grants read-only access only. It cannot modify your jobs, submit proposals, change billing settings, or access passwords and private messages.
      </p>

      {error && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs font-semibold text-rose-700">
          {error}
        </div>
      )}

      <div className="flex items-center gap-3">
        <button
          type="button"
          disabled={isSubmitting}
          onClick={() => handleDecision("deny")}
          className="flex-1 rounded-xl border border-zinc-300 bg-white px-4 py-2.5 text-xs font-bold text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200"
        >
          Deny
        </button>
        <button
          type="button"
          disabled={isSubmitting}
          onClick={() => handleDecision("approve")}
          className="flex-1 rounded-xl bg-emerald-600 px-4 py-2.5 text-xs font-bold text-white hover:bg-emerald-500 disabled:opacity-50"
        >
          {isSubmitting ? "Authorizing..." : "Approve & Connect"}
        </button>
      </div>
    </div>
  );
}
