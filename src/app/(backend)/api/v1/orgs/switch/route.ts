import { cookies } from "next/headers";
import { NextRequest, NextResponse } from "next/server";

import { requireContext } from "@/libs/server/context";
import { errorResponse, HttpError, readJson, requireString } from "@/libs/server/http";
import { createClient } from "@/libs/supabase/server";
import OrganizationService, { ACTIVE_ORG_COOKIE } from "@/services/organization";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(request: NextRequest) {
  try {
    const { user } = await requireContext();
    const body = await readJson<{ orgId?: unknown }>(request);
    const orgId = requireString(body.orgId, "orgId", 64);

    if (!UUID_REGEX.test(orgId)) {
      throw new HttpError(400, "orgId must be a valid UUID");
    }

    const orgs = await new OrganizationService(await createClient()).listForUser(user.id);
    const target = orgs.find((o) => o.id === orgId);
    if (!target) {
      throw new HttpError(403, "You are not a member of this organization.");
    }

    (await cookies()).set(ACTIVE_ORG_COOKIE, target.id, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: 60 * 60 * 24 * 365,
    });

    return NextResponse.json({ activeOrgId: target.id, name: target.name }, { status: 200 });
  } catch (error) {
    return errorResponse(error, "orgs:switch");
  }
}
