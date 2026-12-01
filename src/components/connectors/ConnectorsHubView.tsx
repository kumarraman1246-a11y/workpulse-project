"use client";

import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { AiConnectorProvider } from "@prisma/client";
import {
  getMyConnectorStatusesAction,
  revokeConnectorAction,
  type ConnectorConnectionDto,
} from "@/lib/actions/connectors";
import {
  getProviderDefinition,
  MCP_READ_ONLY_TOOLS,
} from "@/lib/connectors/registry";
import { ProviderConnectorCard } from "./ProviderConnectorCard";
import { CustomMcpClientCard } from "./CustomMcpClientCard";

interface ConnectorsHubViewProps {
  initialConnections: ConnectorConnectionDto[];
  mcpEndpoint: string;
  protectedResourceMetadataUrl: string;
  authServerMetadataUrl: string;
}

export function ConnectorsHubView({
  initialConnections,
  mcpEndpoint,
  protectedResourceMetadataUrl,
  authServerMetadataUrl,
}: ConnectorsHubViewProps) {
  const [connections, setConnections] =
    useState<ConnectorConnectionDto[]>(initialConnections);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const refreshInFlightRef = useRef(false);

  const chatgptConn =
    connections.find((c) => c.providerId === AiConnectorProvider.CHATGPT) ?? null;
  const claudeConn =
    connections.find((c) => c.providerId === AiConnectorProvider.CLAUDE) ?? null;
  const customConns = connections.filter(
    (c) => c.providerId === AiConnectorProvider.CUSTOM_MCP
  );

  const refreshStatuses = useCallback(() => {
    if (refreshInFlightRef.current) {
      return;
    }
    refreshInFlightRef.current = true;
    setErrorMsg(null);
    startTransition(async () => {
      try {
        const res = await getMyConnectorStatusesAction();
        if (!res.success || !res.connections) {
          setErrorMsg(res.error || "Unable to refresh connector statuses.");
          return;
        }
        setConnections(res.connections);
      } finally {
        refreshInFlightRef.current = false;
      }
    });
  }, []);

  useEffect(() => {
    const handleFocus = () => {
      refreshStatuses();
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        refreshStatuses();
      }
    };

    window.addEventListener("focus", handleFocus);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      window.removeEventListener("focus", handleFocus);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [refreshStatuses]);

  async function handleDisconnect(connectionId: string) {
    setErrorMsg(null);
    setSuccessMsg(null);
    startTransition(async () => {
      const res = await revokeConnectorAction(connectionId);
      if (!res.success) {
        setErrorMsg(res.error || "Failed to disconnect provider.");
        return;
      }
      const updated = await getMyConnectorStatusesAction();
      if (updated.success && updated.connections) {
        setConnections(updated.connections);
      }
      setSuccessMsg("AI connector disconnected and OAuth tokens revoked.");
    });
  }

  return (
    <div className="mx-auto max-w-6xl px-4 sm:px-6 lg:px-8 py-8 sm:py-10 space-y-8">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-zinc-200 dark:border-zinc-800 pb-6">
        <div className="max-w-2xl space-y-2">
          <span className="inline-flex items-center rounded-full bg-emerald-100 px-3 py-1 text-[11px] font-bold text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300">
            Model Context Protocol (OAuth 2.1)
          </span>
          <h1 className="text-2xl sm:text-3xl font-black tracking-tight text-zinc-950 dark:text-white">
            AI Connectors
          </h1>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            Connect your WorkPulse freelancer account to external AI assistants using our secure, read-only remote MCP server.
          </p>
        </div>

        <button
          type="button"
          disabled={isPending}
          onClick={refreshStatuses}
          className="rounded-xl border border-zinc-300 bg-white px-4 py-2 text-xs font-bold text-zinc-800 hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 transition"
        >
          {isPending ? "Refreshing..." : "Refresh Status"}
        </button>
      </div>

      {errorMsg && (
        <div className="rounded-2xl border border-rose-200 bg-rose-50 p-4 text-xs font-semibold text-rose-800 dark:border-rose-900/50 dark:bg-rose-950/30 dark:text-rose-300">
          {errorMsg}
        </div>
      )}

      {successMsg && (
        <div className="rounded-2xl border border-emerald-200 bg-emerald-50 p-4 text-xs font-semibold text-emerald-800 dark:border-emerald-900/50 dark:bg-emerald-950/30 dark:text-emerald-300">
          {successMsg}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <ProviderConnectorCard
          provider={getProviderDefinition(AiConnectorProvider.CHATGPT)}
          connection={chatgptConn}
          mcpEndpoint={mcpEndpoint}
          planNote="Requires ChatGPT Developer Mode (subject to OpenAI plan and workspace settings). Add the remote MCP server once, then complete WorkPulse OAuth 2.1 authorization."
          isBusy={isPending}
          onDisconnect={handleDisconnect}
        />

        <ProviderConnectorCard
          provider={getProviderDefinition(AiConnectorProvider.CLAUDE)}
          connection={claudeConn}
          mcpEndpoint={mcpEndpoint}
          planNote="Add WorkPulse once in Claude Settings → Connectors → Add custom connector (Team/Enterprise plans may require an organization admin). Completes via OAuth 2.1 with PKCE."
          isBusy={isPending}
          onDisconnect={handleDisconnect}
        />

        <CustomMcpClientCard
          mcpEndpoint={mcpEndpoint}
          protectedResourceMetadataUrl={protectedResourceMetadataUrl}
          authServerMetadataUrl={authServerMetadataUrl}
          connections={customConns}
          isBusy={isPending}
          onDisconnect={handleDisconnect}
        />
      </div>

      <div className="rounded-3xl border border-zinc-200 bg-zinc-50/80 p-6 dark:border-zinc-800 dark:bg-zinc-900/60 space-y-2">
        <h2 className="text-sm font-extrabold text-zinc-900 dark:text-white">
          Permissions & Privacy Guarantee
        </h2>
        <p className="text-xs text-zinc-600 dark:text-zinc-400">
          WorkPulse AI connectors grant <strong>read-only</strong> access across{" "}
          {MCP_READ_ONLY_TOOLS.length} tools (
          {MCP_READ_ONLY_TOOLS.map((tool, idx) => (
            <span key={tool}>
              {idx > 0 ? ", " : ""}
              <code className="font-mono">{tool}</code>
            </span>
          ))}
          ). Connecting an AI assistant does <strong>not</strong> authorize it to apply for jobs, submit proposals, send messages, or make payments. Each provider connection is isolated and can be revoked independently at any time.
        </p>
      </div>
    </div>
  );
}
