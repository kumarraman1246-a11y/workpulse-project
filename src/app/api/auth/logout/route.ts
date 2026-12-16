import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getCurrentUser } from "@/lib/session";

const CANONICAL_AUTH_COOKIES = [
  "authjs.session-token",
  "authjs.session-token.0",
  "__Secure-authjs.session-token",
  "__Secure-authjs.session-token.0",
  "next-auth.session-token",
  "next-auth.session-token.0",
  "__Secure-next-auth.session-token",
  "__Secure-next-auth.session-token.0",
  "authjs.csrf-token",
  "__Host-authjs.csrf-token",
  "__Secure-authjs.csrf-token",
  "next-auth.csrf-token",
  "__Host-next-auth.csrf-token",
];

/**
 * Single-roundtrip logout endpoint.
 * Increments the user's sessionVersion in MongoDB, clears all Auth.js/NextAuth cookies
 * directly on the HTTP 303 redirect response, and redirects immediately to "/".
 */
export async function POST(request: NextRequest) {
  try {
    const currentUser = await getCurrentUser();
    if (currentUser?.id) {
      await prisma.user.update({
        where: { id: currentUser.id },
        data: { sessionVersion: { increment: 1 } },
      });
    }
  } catch (err) {
    console.warn(
      "[WorkPulse Logout Warning] Could not increment sessionVersion:",
      err instanceof Error ? err.message : "DB error"
    );
  }

  const forwardedHost =
    request.headers.get("x-forwarded-host") || request.headers.get("host");
  const forwardedProto =
    request.headers.get("x-forwarded-proto") ||
    request.nextUrl.protocol.replace(":", "") ||
    "http";
  const redirectBase = forwardedHost
    ? `${forwardedProto}://${forwardedHost}`
    : request.nextUrl.origin;

  const response = NextResponse.redirect(new URL("/", redirectBase), { status: 303 });
  const isProd = process.env.NODE_ENV === "production";
  const cookieNames = new Set<string>(CANONICAL_AUTH_COOKIES);

  for (const cookie of request.cookies.getAll()) {
    const name = cookie.name;
    if (
      name.includes("session-token") ||
      name.includes("csrf-token") ||
      name.includes("callback-url") ||
      name.includes("authjs") ||
      name.includes("next-auth")
    ) {
      cookieNames.add(name);
    }
  }

  for (const name of cookieNames) {
    const isSecure = name.startsWith("__Secure-") || name.startsWith("__Host-") || isProd;
    response.cookies.set(name, "", {
      path: "/",
      maxAge: 0,
      expires: new Date(0),
      secure: isSecure,
      sameSite: "lax",
      httpOnly: true,
    });
  }

  return response;
}
