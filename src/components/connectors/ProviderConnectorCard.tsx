"use client";

import { useState } from "react";
import { ConnectorConnectionStatus } from "@prisma/client";
import type { ConnectorConnectionDto } from "@/lib/actions/connectors";
import {
  inspectMcpEndpointReachability,
  type AiProviderDefinition,
} from "@/lib/connectors/registry";
import { formatDate } from "@/lib/utils";

interface ProviderConnectorCardProps {
  provider: AiProviderDefinition;
  connection: ConnectorConnectionDto | null;
  mcpEndpoint: string;
  planNote: string;
  isBusy: boolean;
  onDisconnect: (connectionId: string) => Promise<void>;
}

const STATUS_BADGE: Record<
  ConnectorConnectionStatus | "NOT_CONNECTED",
  { label: string; className: string }
> = {
  [ConnectorConnectionStatus.ACTIVE]: {
    label: "Connected",
    className:
      "bg-emerald-100 text-emerald-800 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800",
  },
  [ConnectorConnectionStatus.REVOKED]: {
    label: "Revoked",
    className:
      "bg-zinc-100 text-zinc-700 border-zinc-200 dark:bg-zinc-800 dark:text-zinc-300 dark:border-zinc-700",
  },
  [ConnectorConnectionStatus.EXPIRED]: {
    label: "Expired",
    className:
      "bg-amber-100 text-amber-800 border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800",
  },
  NOT_CONNECTED: {
    label: "Not connected",
    className:
      "bg-zinc-100 text-zinc-600 border-zinc-200 dark:bg-zinc-800 dark:text-zinc-400 dark:border-zinc-700",
  },
};

export function ProviderConnectorCard({
  provider,
  connection,
  mcpEndpoint,
  planNote,
  isBusy,
  onDisconnect,
}: ProviderConnectorCardProps) {
  const [showInstructions, setShowInstructions] = useState(false);
  const [copied, setCopied] = useState(false);
  const [connectNotice, setConnectNotice] = useState<string | null>(null);

  const effectiveStatus = connection ? connection.status : "NOT_CONNECTED";
  const badge = STATUS_BADGE[effectiveStatus];
  const isConnected = effectiveStatus === ConnectorConnectionStatus.ACTIVE;
  const reachability = inspectMcpEndpointReachability(mcpEndpoint);

  async function handleCopyEndpoint() {
    if (!reachability.isPublicHttps) {
      setConnectNotice(
        "Local/non-HTTPS endpoint is not reachable by cloud-hosted AI clients."
      );
      return;
    }
    try {
      await navigator.clipboard.writeText(mcpEndpoint);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard unavailable
    }
  }

  async function handleConnectClick() {
    setShowInstructions(true);
    setConnectNotice(null);

    if (reachability.isPublicHttps) {
      try {
        await navigator.clipboard.writeText(mcpEndpoint);
        setCopied(true);
        setConnectNotice(
          `WorkPulse MCP URL copied. Add or open the WorkPulse connector in ${provider.displayName}, then complete WorkPulse OAuth authorization. Status updates only after OAuth succeeds.`
        );
        setTimeout(() => setCopied(false), 3000);
      } catch {
        setConnectNotice(
          `Copy the WorkPulse MCP URL above, add it once in ${provider.displayName}, and complete WorkPulse OAuth authorization.`
        );
      }
    } else {
      setConnectNotice(
        `Local development URL detected (${mcpEndpoint}). Cloud-hosted ${provider.displayName} cannot connect to localhost — use a deployed HTTPS URL or HTTPS tunnel.`
      );
    }

    if (provider.externalSetupUrl) {
      window.open(provider.externalSetupUrl, "_blank", "noopener,noreferrer");
    }
  }

  return (
    <div className="rounded-3xl border border-zinc-200 bg-white p-6 shadow-sm dark:border-zinc-800 dark:bg-zinc-900 flex flex-col justify-between gap-5">
      <div className="space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-extrabold text-zinc-950 dark:text-white">
              {provider.displayName}
            </h2>
            <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
              {provider.shortDescription}
            </p>
          </div>
          <span
            className={`shrink-0 rounded-full border px-3 py-1 text-[11px] font-bold ${badge.className}`}
          >
            {badge.label}
          </span>
        </div>

        <div className="rounded-2xl border border-zinc-200/80 bg-zinc-50/70 p-3 dark:border-zinc-800 dark:bg-zinc-950/40 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[10px] font-bold uppercase tracking-wider text-zinc-400">
              MCP Endpoint
            </span>
            {reachability.isPublicHttps ? (
              <button
                type="button"
                onClick={handleCopyEndpoint}
                className="text-[11px] font-bold text-emerald-600 hover:text-emerald-500"
              >
                {copied ? "Copied!" : "Copy URL"}
              </button>
            ) : (
              <span className="text-[10px] font-bold text-amber-600 dark:text-amber-400">
                Local / Non-HTTPS
              </span>
            )}
          </div>
          <p className="text-[11px] font-mono text-zinc-800 dark:text-zinc-200 break-all">
            {mcpEndpoint}
          </p>
        </div>

        {!reachability.isPublicHttps && reachability.reason && (
          <div className="rounded-2xl border border-amber-200 bg-amber-50/80 p-3 text-[11px] text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/20 dark:text-amber-200">
            <p className="font-bold">Local Development Notice</p>
            <p className="mt-0.5 text-amber-800 dark:text-amber-300">
              {reachability.reason}
            </p>
          </div>
        )}

        <p className="text-[11px] text-zinc-500 dark:text-zinc-400">{planNote}</p>

        {connection && (
          <div className="rounded-2xl border border-zinc-200/80 bg-zinc-50/50 p-3.5 dark:border-zinc-800 dark:bg-zinc-950/30 space-y-2 text-xs">
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-zinc-500">Last authorized:</span>
              <span className="font-semibold text-zinc-800 dark:text-zinc-200" suppressHydrationWarning>
                {formatDate(connection.lastAuthorizedAt)}
              </span>
            </div>
            {connection.lastUsedAt && (
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-zinc-500">Last used:</span>
                <span className="font-semibold text-zinc-800 dark:text-zinc-200" suppressHydrationWarning>
                  {formatDate(connection.lastUsedAt)}
                </span>
              </div>
            )}
            <div className="pt-1">
              <p className="text-[10px] font-bold uppercase tracking-wider text-zinc-400 mb-1">
                Granted Scopes (Read-Only)
              </p>
              <div className="flex flex-wrap gap-1.5">
                {connection.grantedScopes.map((scope) => (
                  <span
                    key={scope}
                    className="rounded-lg bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-[10px] font-mono text-emerald-800 dark:bg-emerald-950/40 dark:border-emerald-800 dark:text-emerald-300"
                  >
                    {scope}
                  </span>
                ))}
              </div>
            </div>
          </div>
        )}

        {showInstructions && (
          <div className="rounded-2xl border border-emerald-200/80 bg-emerald-50/50 p-3.5 dark:border-emerald-900/50 dark:bg-emerald-950/20 space-y-2">
            <p className="text-[11px] font-bold text-zinc-900 dark:text-zinc-100">
              One-Time Setup in {provider.displayName}
            </p>
            {connectNotice && (
              <p className="text-[11px] font-semibold text-emerald-800 dark:text-emerald-300">
                {connectNotice}
              </p>
            )}
            <ol className="list-decimal list-inside space-y-1 text-[11px] text-zinc-700 dark:text-zinc-300">
              {provider.setupInstructions.map((step, i) => (
                <li key={i}>{step}</li>
              ))}
            </ol>
            <p className="text-[10px] text-zinc-500 dark:text-zinc-400">
              Add the remote MCP server once in {provider.displayName}, then complete WorkPulse OAuth authorization. Status refreshes automatically when you return to this tab.
            </p>
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2 pt-2">
        <button
          type="button"
          onClick={handleConnectClick}
          className={
            isConnected
              ? "flex-1 rounded-xl border border-zinc-300 bg-white px-3.5 py-2.5 text-xs font-bold text-zinc-800 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 transition"
              : "flex-1 rounded-xl bg-emerald-600 px-3.5 py-2.5 text-xs font-bold text-white shadow-sm hover:bg-emerald-500 transition active:scale-95"
          }
        >
          {isConnected
            ? `Open ${provider.displayName}`
            : provider.externalSetupLabel || `Connect ${provider.displayName}`}
        </button>

        <button
          type="button"
          onClick={() => setShowInstructions((prev) => !prev)}
          className="rounded-xl border border-zinc-300 bg-white px-3 py-2.5 text-xs font-bold text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 transition"
        >
          {showInstructions ? "Hide Steps" : "Setup Steps"}
        </button>

        {isConnected && connection && (
          <button
            type="button"
            disabled={isBusy}
            onClick={() => onDisconnect(connection.id)}
            className="rounded-xl bg-rose-600 px-3.5 py-2.5 text-xs font-bold text-white hover:bg-rose-500 disabled:opacity-50 transition"
          >
            {isBusy ? "Disconnecting..." : "Disconnect"}
          </button>
        )}
      </div>
    </div>
  );
}
