import { cookies } from "next/headers";
import { NextRequest, NextResponse } from "next/server";

import { requireContext } from "@/libs/server/context";
import { errorResponse, HttpError, readJson, requireString } from "@/libs/server/http";
import { createClient } from "@/libs/supabase/server";
import OrganizationService, { ACTIVE_ORG_COOKIE } from "@/services/organization";

function mapAcceptError(err: unknown): HttpError | null {
  if (!err || typeof err !== "object") return null;
  const code = (err as { code?: string }).code;
  const msg = (err as { message?: string }).message ?? "";
  if (code === "P0002") return new HttpError(404, "Invitation not found.");
  if (code === "42501") {
    return new HttpError(403, msg || "Email verification or match required to accept invitation.");
  }
  if (code === "22023") return new HttpError(400, msg || "Invitation is invalid or expired.");
  return null;
}

export async function POST(request: NextRequest) {
  try {
    await requireContext();
    const body = await readJson<{ token?: unknown }>(request);
    const token = requireString(body.token, "token", 256);

    const orgService = new OrganizationService(await createClient());
    let orgId: string;
    try {
      orgId = await orgService.acceptInvitation(token);
    } catch (err) {
      const mapped = mapAcceptError(err);
      if (mapped) throw mapped;
      throw err;
    }

    (await cookies()).set(ACTIVE_ORG_COOKIE, orgId, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: 60 * 60 * 24 * 365,
    });

    return NextResponse.json({ orgId, accepted: true }, { status: 200 });
  } catch (error) {
    return errorResponse(error, "orgs:invitations:accept");
  }
}
