import { NextResponse } from "next/server";
import { z } from "zod";
import { Role } from "@prisma/client";
import { getCurrentUser } from "@/lib/session";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";
import {
  buildAuthorizationRedirectUrl,
  verifyConsentStateToken,
} from "@/lib/oauth/config";
import {
  issueAuthorizationCode,
  resolveAndValidateOAuthClient,
} from "@/lib/oauth/store";

const ConsentBodySchema = z.object({
  consentToken: z.string().min(20),
  decision: z.enum(["approve", "deny"]),
});

export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json(
      { success: false, error: "Authentication required." },
      { status: 401 }
    );
  }

  if (user.role !== Role.FREELANCER || !user.roleSelected) {
    return NextResponse.json(
      { success: false, error: "Only freelancer accounts can authorize MCP access." },
      { status: 403 }
    );
  }

  const clientIp = await getClientIp();
  const rl = await checkRateLimit(`oauth-consent:${user.id}:${clientIp}`, {
    limit: 20,
    windowMs: 60_000,
  });
  if (!rl.success) {
    return NextResponse.json(
      { success: false, error: "Too many authorization attempts. Please wait." },
      { status: 429 }
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { success: false, error: "Invalid JSON body." },
      { status: 400 }
    );
  }

  const parsed = ConsentBodySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { success: false, error: "Invalid consent request." },
      { status: 400 }
    );
  }

  const consent = verifyConsentStateToken(parsed.data.consentToken);
  if (!consent || consent.userId !== user.id) {
    return NextResponse.json(
      {
        success: false,
        error: "Authorization session expired or does not match your account.",
      },
      { status: 400 }
    );
  }

  let client;
  try {
    client = await resolveAndValidateOAuthClient(
      consent.clientId,
      consent.redirectUri
    );
  } catch {
    return NextResponse.json(
      { success: false, error: "OAuth client validation failed." },
      { status: 400 }
    );
  }

  if (parsed.data.decision === "deny") {
    const redirectTo = buildAuthorizationRedirectUrl(consent.redirectUri, {
      error: "access_denied",
      error_description: "The user denied the authorization request.",
      state: consent.state,
    });
    return NextResponse.json({ success: true, redirectTo }, { status: 200 });
  }

  const code = await issueAuthorizationCode({
    userId: user.id,
    client,
    redirectUri: consent.redirectUri,
    resource: consent.resource,
    scopes: consent.scopes,
    codeChallenge: consent.codeChallenge,
  });

  const redirectTo = buildAuthorizationRedirectUrl(consent.redirectUri, {
    code,
    state: consent.state,
  });

  return NextResponse.json({ success: true, redirectTo }, { status: 200 });
}
