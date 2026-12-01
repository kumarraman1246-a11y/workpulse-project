import { NextResponse } from "next/server";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";
import {
  exchangeAuthorizationCodeGrant,
  exchangeRefreshTokenGrant,
  OAuthProtocolError,
  resolveAndValidateOAuthClient,
  verifyClientTokenAuthentication,
} from "@/lib/oauth/store";

function extractClientCredentials(
  request: Request,
  bodyParams: Record<string, string | undefined>
): { clientId?: string; clientSecret?: string } {
  const authHeader = request.headers.get("authorization");
  if (authHeader && authHeader.toLowerCase().startsWith("basic ")) {
    try {
      const decoded = Buffer.from(authHeader.slice(6).trim(), "base64").toString("utf8");
      const sep = decoded.indexOf(":");
      if (sep !== -1) {
        return {
          clientId: decodeURIComponent(decoded.slice(0, sep)),
          clientSecret: decodeURIComponent(decoded.slice(sep + 1)),
        };
      }
    } catch {
      return {};
    }
  }
  return {
    clientId: bodyParams.client_id,
    clientSecret: bodyParams.client_secret,
  };
}

async function parseTokenBody(
  request: Request
): Promise<Record<string, string | undefined> | null> {
  const contentType = request.headers.get("content-type") || "";
  try {
    if (contentType.includes("application/json")) {
      const json = (await request.json()) as Record<string, unknown>;
      const out: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(json)) {
        if (typeof v === "string") out[k] = v;
      }
      return out;
    }
    const text = await request.text();
    const params = new URLSearchParams(text);
    const out: Record<string, string | undefined> = {};
    params.forEach((v, k) => {
      out[k] = v;
    });
    return out;
  } catch {
    return null;
  }
}

export async function POST(request: Request) {
  const clientIp = await getClientIp();
  const rl = await checkRateLimit(`oauth-token:${clientIp}`, {
    limit: 30,
    windowMs: 60_000,
  });
  if (!rl.success) {
    return NextResponse.json(
      { error: "invalid_request", error_description: "Rate limit exceeded." },
      { status: 429, headers: { "Cache-Control": "no-store" } }
    );
  }

  const params = await parseTokenBody(request);
  if (!params) {
    return NextResponse.json(
      { error: "invalid_request", error_description: "Malformed token request body." },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }

  const { clientId, clientSecret } = extractClientCredentials(request, params);
  if (!clientId) {
    return NextResponse.json(
      { error: "invalid_client", error_description: "Missing client_id." },
      { status: 401, headers: { "Cache-Control": "no-store" } }
    );
  }

  try {
    const client = await resolveAndValidateOAuthClient(clientId);
    if (!verifyClientTokenAuthentication(client, clientSecret)) {
      return NextResponse.json(
        { error: "invalid_client", error_description: "Client authentication failed." },
        { status: 401, headers: { "Cache-Control": "no-store" } }
      );
    }

    const grantType = params.grant_type;
    if (grantType === "authorization_code") {
      if (!params.code || !params.redirect_uri || !params.code_verifier) {
        return NextResponse.json(
          {
            error: "invalid_request",
            error_description: "Missing code, redirect_uri, or code_verifier.",
          },
          { status: 400, headers: { "Cache-Control": "no-store" } }
        );
      }

      const tokens = await exchangeAuthorizationCodeGrant({
        client,
        code: params.code,
        redirectUri: params.redirect_uri,
        codeVerifier: params.code_verifier,
        requestedResource: params.resource,
      });

      return NextResponse.json(tokens, {
        status: 200,
        headers: { "Cache-Control": "no-store", Pragma: "no-cache" },
      });
    }

    if (grantType === "refresh_token") {
      if (!params.refresh_token) {
        return NextResponse.json(
          { error: "invalid_request", error_description: "Missing refresh_token." },
          { status: 400, headers: { "Cache-Control": "no-store" } }
        );
      }

      const tokens = await exchangeRefreshTokenGrant({
        client,
        refreshToken: params.refresh_token,
        requestedScope: params.scope,
        requestedResource: params.resource,
      });

      return NextResponse.json(tokens, {
        status: 200,
        headers: { "Cache-Control": "no-store", Pragma: "no-cache" },
      });
    }

    return NextResponse.json(
      { error: "unsupported_grant_type", error_description: "Unsupported grant_type." },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    if (err instanceof OAuthProtocolError) {
      return NextResponse.json(
        { error: err.oauthError, error_description: err.message },
        { status: err.statusCode, headers: { "Cache-Control": "no-store" } }
      );
    }
    return NextResponse.json(
      { error: "server_error", error_description: "Token exchange failed." },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
