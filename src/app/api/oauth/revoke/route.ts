import { NextResponse } from "next/server";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";
import {
  resolveAndValidateOAuthClient,
  revokeOAuthToken,
  verifyClientTokenAuthentication,
} from "@/lib/oauth/store";

export async function POST(request: Request) {
  const clientIp = await getClientIp();
  const rl = await checkRateLimit(`oauth-revoke:${clientIp}`, {
    limit: 30,
    windowMs: 60_000,
  });
  if (!rl.success) {
    return NextResponse.json(
      { error: "invalid_request", error_description: "Rate limit exceeded." },
      { status: 429 }
    );
  }

  let token: string | undefined;
  let clientId: string | undefined;
  let clientSecret: string | undefined;

  const authHeader = request.headers.get("authorization");
  if (authHeader && authHeader.toLowerCase().startsWith("basic ")) {
    try {
      const decoded = Buffer.from(authHeader.slice(6).trim(), "base64").toString("utf8");
      const sep = decoded.indexOf(":");
      if (sep !== -1) {
        clientId = decodeURIComponent(decoded.slice(0, sep));
        clientSecret = decodeURIComponent(decoded.slice(sep + 1));
      }
    } catch {
      // ignore
    }
  }

  try {
    const contentType = request.headers.get("content-type") || "";
    if (contentType.includes("application/json")) {
      const json = (await request.json()) as Record<string, unknown>;
      if (typeof json.token === "string") token = json.token;
      if (!clientId && typeof json.client_id === "string") clientId = json.client_id;
      if (!clientSecret && typeof json.client_secret === "string") {
        clientSecret = json.client_secret;
      }
    } else {
      const params = new URLSearchParams(await request.text());
      token = params.get("token") || undefined;
      clientId = clientId || params.get("client_id") || undefined;
      clientSecret = clientSecret || params.get("client_secret") || undefined;
    }
  } catch {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  if (!token || !clientId) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  try {
    const client = await resolveAndValidateOAuthClient(clientId);
    if (!verifyClientTokenAuthentication(client, clientSecret)) {
      return NextResponse.json({ error: "invalid_client" }, { status: 401 });
    }
    await revokeOAuthToken({ token, client });
  } catch {
    // RFC 7009: Invalid tokens still return 200 OK
  }

  return NextResponse.json({ revoked: true }, { status: 200 });
}
