import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import { applySecurityHeaders, CspMode, verifyCsrfOrigin } from "@/libs/server/securityHeaders";
import { updateSession } from "@/libs/supabase/middleware";

function generateNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/**
 * Edge boundary:
 * 1. Verifies same-origin CSRF headers on mutating `/api/*` requests (except webhooks & crons).
 * 2. Refreshes the Supabase session cookie via `getUser()`.
 * 3. Redirects anonymous users away from `/dashboard`.
 * 4. Attaches security headers and nonce-based CSP (`CSP_MODE`).
 */
export async function proxy(request: NextRequest) {
  const csrf = verifyCsrfOrigin({
    method: request.method,
    pathname: request.nextUrl.pathname,
    originHeader: request.headers.get("origin"),
    refererHeader: request.headers.get("referer"),
    expectedProjectUrl: process.env.NEXT_PUBLIC_PROJECT_URL,
    fallbackRequestUrl: request.url,
  });

  if (!csrf.ok) {
    return NextResponse.json({ error: csrf.reason }, { status: 403 });
  }

  const nonce = generateNonce();
  request.headers.set("x-nonce", nonce);

  const { response, user } = await updateSession(request);

  const cspMode: CspMode = process.env.CSP_MODE === "enforce" ? "enforce" : "report-only";
  const secOpts = {
    nonce,
    cspMode,
    supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL,
    isDev: process.env.NODE_ENV !== "production",
  };

  if (request.nextUrl.pathname.startsWith("/dashboard") && !user) {
    const redirect = NextResponse.redirect(new URL("/signin", request.url));
    response.cookies.getAll().forEach((c) => redirect.cookies.set(c));
    applySecurityHeaders(redirect.headers, secOpts);
    return redirect;
  }

  applySecurityHeaders(response.headers, secOpts);
  return response;
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
