import { NextResponse } from "next/server";
import { z } from "zod";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";
import { validateOAuthRedirectUri } from "@/lib/oauth/cimd";
import { registerDcrOAuthClient } from "@/lib/oauth/store";

const DcrRequestSchema = z.object({
  client_name: z.string().trim().min(1).max(120).default("MCP Client"),
  redirect_uris: z.array(z.string().min(1).max(2048)).min(1).max(20),
  token_endpoint_auth_method: z
    .enum(["none", "client_secret_post", "client_secret_basic"])
    .default("none"),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
});

export async function POST(request: Request) {
  const clientIp = await getClientIp();
  const rl = await checkRateLimit(`oauth-dcr:${clientIp}`, {
    limit: 10,
    windowMs: 15 * 60_000,
  });
  if (!rl.success) {
    return NextResponse.json(
      { error: "too_many_requests", error_description: "Rate limit exceeded." },
      { status: 429 }
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "invalid_client_metadata", error_description: "Invalid JSON body." },
      { status: 400 }
    );
  }

  const parsed = DcrRequestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: "invalid_client_metadata",
        error_description: parsed.error.issues[0]?.message || "Invalid client metadata.",
      },
      { status: 400 }
    );
  }

  const { client_name, redirect_uris, token_endpoint_auth_method } = parsed.data;

  for (const uri of redirect_uris) {
    if (!validateOAuthRedirectUri(uri)) {
      return NextResponse.json(
        {
          error: "invalid_redirect_uri",
          error_description: "All redirect_uris must be valid HTTPS or loopback URIs.",
        },
        { status: 400 }
      );
    }
  }

  const { client, clientSecret } = await registerDcrOAuthClient({
    clientName: client_name,
    redirectUris: redirect_uris,
    tokenEndpointAuthMethod: token_endpoint_auth_method,
  });

  return NextResponse.json(
    {
      client_id: client.clientId,
      ...(clientSecret ? { client_secret: clientSecret } : {}),
      client_name: client.clientName,
      redirect_uris: client.redirectUris,
      token_endpoint_auth_method: client.tokenEndpointAuthMethod,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    },
    {
      status: 201,
      headers: { "Cache-Control": "no-store" },
    }
  );
}
