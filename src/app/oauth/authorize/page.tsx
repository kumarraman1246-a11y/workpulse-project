import { Suspense } from "react";
import { connection } from "next/server";
import { redirect } from "next/navigation";
import { Role } from "@prisma/client";
import { getCurrentUser } from "@/lib/session";
import { OAuthConsentCard } from "@/components/oauth/OAuthConsentCard";
import {
  buildAuthorizationRedirectUrl,
  createConsentStateToken,
  parseAndValidateScopes,
  validateRequestedResource,
} from "@/lib/oauth/config";
import {
  OAuthProtocolError,
  resolveAndValidateOAuthClient,
} from "@/lib/oauth/store";

interface AuthorizePageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function getParam(
  params: Record<string, string | string[] | undefined>,
  key: string
): string | undefined {
  const val = params[key];
  return typeof val === "string" ? val : Array.isArray(val) ? val[0] : undefined;
}

function ErrorCard({ title, message }: { title: string; message: string }) {
  return (
    <div className="min-h-[70vh] flex items-center justify-center px-4">
      <div className="w-full max-w-md rounded-3xl border border-rose-200 bg-white p-6 sm:p-8 shadow-sm space-y-3">
        <h1 className="text-lg font-extrabold text-rose-900">{title}</h1>
        <p className="text-xs text-rose-700">{message}</p>
      </div>
    </div>
  );
}

async function AuthorizeContent({ searchParams }: AuthorizePageProps) {
  await connection();
  const params = await searchParams;

  const clientId = getParam(params, "client_id");
  const redirectUri = getParam(params, "redirect_uri");
  const responseType = getParam(params, "response_type");
  const codeChallenge = getParam(params, "code_challenge");
  const codeChallengeMethod = getParam(params, "code_challenge_method");
  const state = getParam(params, "state");
  const scopeRaw = getParam(params, "scope");
  const resourceRaw = getParam(params, "resource");

  // Rebuild query string for login redirect if unauthenticated
  const queryEntries = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (typeof v === "string") queryEntries.set(k, v);
  }
  const currentAuthorizeUrl = `/oauth/authorize?${queryEntries.toString()}`;

  const user = await getCurrentUser();
  if (!user) {
    redirect(`/login?redirectTo=${encodeURIComponent(currentAuthorizeUrl)}`);
  }

  if (!user.roleSelected) {
    redirect(`/onboarding/role`);
  }

  if (user.role !== Role.FREELANCER) {
    return (
      <ErrorCard
        title="Freelancer Account Required"
        message="Only WorkPulse freelancer accounts can authorize AI MCP connectors. Please sign in with your freelancer account."
      />
    );
  }

  if (!clientId || !redirectUri) {
    return (
      <ErrorCard
        title="Invalid Authorization Request"
        message="Missing required client_id or redirect_uri parameter."
      />
    );
  }

  let client;
  try {
    client = await resolveAndValidateOAuthClient(clientId, redirectUri);
  } catch (err) {
    const msg =
      err instanceof OAuthProtocolError
        ? err.message
        : "Unable to verify OAuth client or redirect_uri.";
    return <ErrorCard title="Client Verification Failed" message={msg} />;
  }

  // Client and redirect_uri are verified — protocol errors can safely redirect with RFC 9207 `iss`
  if (responseType !== "code") {
    redirect(
      buildAuthorizationRedirectUrl(redirectUri, {
        error: "unsupported_response_type",
        error_description: "Only response_type=code is supported.",
        state,
      })
    );
  }

  if (codeChallengeMethod !== "S256" || !codeChallenge || codeChallenge.length < 43) {
    redirect(
      buildAuthorizationRedirectUrl(redirectUri, {
        error: "invalid_request",
        error_description: "PKCE code_challenge_method=S256 is required.",
        state,
      })
    );
  }

  const validatedResource = validateRequestedResource(resourceRaw);
  if (!validatedResource) {
    redirect(
      buildAuthorizationRedirectUrl(redirectUri, {
        error: "invalid_target",
        error_description: "Requested resource indicator is not valid for this server.",
        state,
      })
    );
  }

  const validatedScopes = parseAndValidateScopes(scopeRaw);
  if (!validatedScopes) {
    redirect(
      buildAuthorizationRedirectUrl(redirectUri, {
        error: "invalid_scope",
        error_description: "One or more requested scopes are unsupported.",
        state,
      })
    );
  }

  const consentToken = createConsentStateToken({
    userId: user.id,
    clientId: client.clientId,
    redirectUri,
    resource: validatedResource,
    scopes: validatedScopes,
    codeChallenge,
    codeChallengeMethod: "S256",
    state,
  });

  return (
    <div className="min-h-[80vh] flex items-center justify-center px-4 py-10">
      <OAuthConsentCard
        consentToken={consentToken}
        clientName={client.clientName}
        clientId={client.clientId}
        verifiedProvider={client.verifiedProvider}
        scopes={validatedScopes}
        userEmail={user.email || "Freelancer"}
      />
    </div>
  );
}

export default function OAuthAuthorizePage(props: AuthorizePageProps) {
  return (
    <Suspense
      fallback={
        <div className="min-h-[70vh] flex items-center justify-center text-xs text-zinc-500">
          Loading authorization request...
        </div>
      }
    >
      <AuthorizeContent {...props} />
    </Suspense>
  );
}
