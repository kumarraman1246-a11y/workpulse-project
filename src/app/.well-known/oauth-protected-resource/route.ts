import { NextResponse } from "next/server";
import { MCP_SCOPES } from "@/lib/connectors/registry";
import { getMcpIssuerUrl, getMcpResourceUri } from "@/lib/oauth/config";

export async function GET() {
  const issuer = getMcpIssuerUrl();
  const resource = getMcpResourceUri();

  return NextResponse.json(
    {
      resource,
      authorization_servers: [issuer],
      scopes_supported: [...MCP_SCOPES],
      bearer_methods_supported: ["header"],
    },
    {
      status: 200,
      headers: {
        "Cache-Control": "public, max-age=300",
      },
    }
  );
}
