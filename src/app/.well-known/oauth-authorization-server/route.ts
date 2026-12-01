import { NextResponse } from "next/server";
import { MCP_SCOPES } from "@/lib/connectors/registry";
import { getMcpIssuerUrl } from "@/lib/oauth/config";

export async function GET() {
  const issuer = getMcpIssuerUrl();

  return NextResponse.json(
    {
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/api/oauth/token`,
      revocation_endpoint: `${issuer}/api/oauth/revoke`,
      registration_endpoint: `${issuer}/api/oauth/register`,
      scopes_supported: [...MCP_SCOPES],
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: [
        "none",
        "client_secret_post",
        "client_secret_basic",
      ],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    },
    {
      status: 200,
      headers: {
        "Cache-Control": "public, max-age=300",
      },
    }
  );
}
