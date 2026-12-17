import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import { updateSession } from "@/libs/supabase/middleware";

/**
 * Only two jobs here: keep the session fresh and keep anonymous users out of
 * /dashboard. Authorization (org, role, plan) is checked again on the server
 * in every page/route via getRequestContext() — never via request headers.
 */
export async function proxy(request: NextRequest) {
  const { response, user } = await updateSession(request);

  if (request.nextUrl.pathname.startsWith("/dashboard") && !user) {
    const redirect = NextResponse.redirect(new URL("/signin", request.url));
    response.cookies.getAll().forEach((c) => redirect.cookies.set(c));
    return redirect;
  }

  return response;
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
