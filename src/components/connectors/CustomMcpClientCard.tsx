"use client";

import { useState } from "react";
import { ConnectorConnectionStatus } from "@prisma/client";
import type { ConnectorConnectionDto } from "@/lib/actions/connectors";
import {
  inspectMcpEndpointReachability,
  MCP_READ_ONLY_TOOLS,
  MCP_SCOPES,
} from "@/lib/connectors/registry";

interface CustomMcpClientCardProps {
  mcpEndpoint: string;
  protectedResourceMetadataUrl: string;
  authServerMetadataUrl: string;
  connections: ConnectorConnectionDto[];
  isBusy: boolean;
  onDisconnect: (connectionId: string) => Promise<void>;
}

export function CustomMcpClientCard({
  mcpEndpoint,
  protectedResourceMetadataUrl,
  authServerMetadataUrl,
  connections,
  isBusy,
  onDisconnect,
}: CustomMcpClientCardProps) {
  const [copied, setCopied] = useState(false);
  const activeConnections = connections.filter(
    (c) => c.status === ConnectorConnectionStatus.ACTIVE
  );
  const reachability = inspectMcpEndpointReachability(mcpEndpoint);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(mcpEndpoint);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard unavailable
    }
  }

  return (
    <div className="rounded-3xl border border-zinc-200 bg-white p-6 shadow-sm dark:border-zinc-800 dark:bg-zinc-900 flex flex-col justify-between gap-5">
      <div className="space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-extrabold text-zinc-950 dark:text-white">
              Custom MCP Clients
            </h2>
            <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
              Connect standards-compliant OAuth 2.1 + Streamable HTTP MCP clients. Unlisted third-party clients are not yet individually verified.
            </p>
          </div>
          <span className="shrink-0 rounded-full border border-zinc-200 bg-zinc-100 px-3 py-1 text-[11px] font-bold text-zinc-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">
            {activeConnections.length > 0
              ? `${activeConnections.length} Connected`
              : "Not yet tested"}
          </span>
        </div>

        <div className="rounded-2xl border border-zinc-200/80 bg-zinc-50/70 p-3 dark:border-zinc-800 dark:bg-zinc-950/40 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[10px] font-bold uppercase tracking-wider text-zinc-400">
              MCP Endpoint
            </span>
            <button
              type="button"
              onClick={handleCopy}
              className="rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-emerald-500 transition"
            >
              {copied ? "Copied!" : "Copy Endpoint"}
            </button>
          </div>
          <p className="text-[11px] font-mono text-zinc-800 dark:text-zinc-200 break-all">
            {mcpEndpoint}
          </p>
          {!reachability.isPublicHttps && (
            <p className="text-[10px] text-amber-700 dark:text-amber-300">
              Local/non-HTTPS endpoint: suitable for local MCP clients (e.g. MCP Inspector), not cloud-hosted assistants.
            </p>
          )}
        </div>

        <div className="space-y-2 text-[11px] text-zinc-600 dark:text-zinc-400">
          <p className="font-bold text-zinc-800 dark:text-zinc-200">
            Authentication & Discovery
          </p>
          <p>
            Requires OAuth 2.1 Authorization Code + PKCE (<code className="font-mono">S256</code>), RFC 8707 resource binding, and CIMD or DCR client registration.
          </p>
          <p className="font-mono text-[10px] break-all text-zinc-500">
            Resource Metadata: {protectedResourceMetadataUrl}
          </p>
          <p className="font-mono text-[10px] break-all text-zinc-500">
            Auth Metadata: {authServerMetadataUrl}
          </p>
        </div>

        <div className="space-y-2">
          <p className="text-[10px] font-bold uppercase tracking-wider text-zinc-400">
            Supported Read-Only Tools & Scopes
          </p>
          <div className="flex flex-wrap gap-1.5">
            {MCP_READ_ONLY_TOOLS.map((tool) => (
              <span
                key={tool}
                className="rounded-lg bg-zinc-100 border border-zinc-200 px-2 py-0.5 text-[10px] font-mono text-zinc-700 dark:bg-zinc-800 dark:border-zinc-700 dark:text-zinc-300"
              >
                {tool}
              </span>
            ))}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {MCP_SCOPES.map((scope) => (
              <span
                key={scope}
                className="rounded-lg bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-[10px] font-mono text-emerald-800 dark:bg-emerald-950/40 dark:border-emerald-800 dark:text-emerald-300"
              >
                {scope}
              </span>
            ))}
          </div>
        </div>

        {activeConnections.length > 0 && (
          <div className="space-y-2 pt-1">
            {activeConnections.map((conn) => (
              <div
                key={conn.id}
                className="flex items-center justify-between gap-2 rounded-xl border border-zinc-200 px-3 py-2 text-xs dark:border-zinc-800"
              >
                <span className="font-semibold text-zinc-800 dark:text-zinc-200">
                  Active Custom Client
                </span>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => onDisconnect(conn.id)}
                  className="rounded-lg bg-rose-600 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-rose-500 disabled:opacity-50"
                >
                  Disconnect
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
