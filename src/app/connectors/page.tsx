import { Suspense } from "react";
import { connection } from "next/server";
import { Role } from "@/types";
import { requireRole } from "@/lib/session";
import { getMyConnectorStatusesAction } from "@/lib/actions/connectors";
import { ConnectorsHubView } from "@/components/connectors/ConnectorsHubView";

async function ConnectorsContent() {
  await connection();
  await requireRole(Role.FREELANCER, "/connectors");

  const res = await getMyConnectorStatusesAction();

  return (
    <ConnectorsHubView
      initialConnections={res.connections || []}
      mcpEndpoint={res.mcpEndpoint || "/api/mcp"}
      protectedResourceMetadataUrl={
        res.protectedResourceMetadataUrl || "/.well-known/oauth-protected-resource"
      }
      authServerMetadataUrl={
        res.authServerMetadataUrl || "/.well-known/oauth-authorization-server"
      }
    />
  );
}

export default function ConnectorsPage() {
  return (
    <Suspense
      fallback={
        <div className="mx-auto max-w-6xl px-4 sm:px-6 lg:px-8 py-10 text-xs text-zinc-500 animate-pulse">
          Loading AI Connectors...
        </div>
      }
    >
      <ConnectorsContent />
    </Suspense>
  );
}
