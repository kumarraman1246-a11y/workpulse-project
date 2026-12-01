import { NextResponse } from "next/server";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  authenticateMcpRequest,
  buildWwwAuthenticateHeader,
  McpAuthError,
} from "@/lib/mcp/auth-context";
import { createWorkPulseMcpServer } from "@/lib/mcp/server";

export async function POST(request: Request): Promise<Response> {
  let auth;
  try {
    auth = await authenticateMcpRequest(request);
  } catch (err) {
    if (err instanceof McpAuthError) {
      const headers: Record<string, string> = {
        "Cache-Control": "no-store",
      };
      if (err.statusCode === 401) {
        headers["WWW-Authenticate"] = buildWwwAuthenticateHeader(
          err.oauthError,
          err.message
        );
      }
      return NextResponse.json(
        { error: err.oauthError, error_description: err.message },
        { status: err.statusCode, headers }
      );
    }
    return NextResponse.json(
      { error: "server_error", error_description: "Authentication check failed." },
      { status: 500 }
    );
  }

  const server = createWorkPulseMcpServer(auth);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // Stateless per-request transport
    enableJsonResponse: true,
  });

  try {
    await server.connect(transport);
    return await transport.handleRequest(request);
  } finally {
    await transport.close().catch(() => {});
    await server.close().catch(() => {});
  }
}

export async function GET(): Promise<Response> {
  return NextResponse.json(
    {
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed. Use POST /api/mcp." },
      id: null,
    },
    { status: 405, headers: { Allow: "POST" } }
  );
}

export async function DELETE(): Promise<Response> {
  return NextResponse.json(
    {
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed. Stateless MCP server." },
      id: null,
    },
    { status: 405, headers: { Allow: "POST" } }
  );
}
