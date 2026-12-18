import { cookies } from "next/headers";
import { NextRequest, NextResponse } from "next/server";

import { requireContext } from "@/libs/server/context";
import { errorResponse, HttpError, readJson, requireString } from "@/libs/server/http";
import { enforceRateLimit, limits } from "@/libs/server/rateLimit";
import { createClient } from "@/libs/supabase/server";
import OrganizationService, { ACTIVE_ORG_COOKIE } from "@/services/organization";

function mapCreateOrgError(err: unknown): HttpError | null {
  if (!err || typeof err !== "object") return null;
  const code = (err as { code?: string }).code;
  if (code === "P0001") {
    return new HttpError(429, "Organization creation rate limit exceeded.");
  }
  if (code === "54000") {
    return new HttpError(429, "Maximum number of organizations reached.");
  }
  if (code === "22023") {
    return new HttpError(400, "Invalid organization name.");
  }
  return null;
}

export async function GET() {
  try {
    const { user, org: activeOrg } = await requireContext();
    const orgs = await new OrganizationService(await createClient()).listForUser(user.id);

    return NextResponse.json({ activeOrgId: activeOrg.id, organizations: orgs }, { status: 200 });
  } catch (error) {
    return errorResponse(error, "orgs:list");
  }
}

export async function POST(request: NextRequest) {
  try {
    const { user } = await requireContext();
    await enforceRateLimit([limits.createOrgUser(user.id)], { mode: "fail-closed" });

    const body = await readJson<{ name?: unknown }>(request);
    const name = requireString(body.name, "name", 120);

    const supabase = await createClient();
    const orgService = new OrganizationService(supabase);

    let orgId: string;
    try {
      orgId = await orgService.createOrganization(name);
    } catch (err) {
      const mapped = mapCreateOrgError(err);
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

    return NextResponse.json({ id: orgId, name }, { status: 201 });
  } catch (error) {
    return errorResponse(error, "orgs:create");
  }
}
