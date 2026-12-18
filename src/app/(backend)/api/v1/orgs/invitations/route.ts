import crypto from "node:crypto";

import { NextRequest, NextResponse } from "next/server";

import { requireContext } from "@/libs/server/context";
import { errorResponse, HttpError, readJson, requireString } from "@/libs/server/http";
import { enforceRateLimit, limits } from "@/libs/server/rateLimit";
import { createClient } from "@/libs/supabase/server";
import OrganizationService, { InvitableRole } from "@/services/organization";

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET() {
  try {
    const { org } = await requireContext(["owner", "admin"]);
    const invitations = await new OrganizationService(await createClient()).listInvitations(org.id);
    return NextResponse.json({ invitations }, { status: 200 });
  } catch (error) {
    return errorResponse(error, "orgs:invitations:list");
  }
}

export async function POST(request: NextRequest) {
  try {
    const { user, org } = await requireContext(["owner", "admin"]);
    await enforceRateLimit([limits.inviteUser(user.id)], { mode: "fail-closed" });

    const body = await readJson<{ email?: unknown; role?: unknown }>(request);
    const email = requireString(body.email, "email", 320).toLowerCase();
    if (!EMAIL_REGEX.test(email)) {
      throw new HttpError(400, "Invalid email address.");
    }

    const rawRole = body.role === undefined ? "member" : requireString(body.role, "role", 16);
    if (rawRole !== "admin" && rawRole !== "member") {
      throw new HttpError(400, "Role must be 'admin' or 'member'.");
    }
    const role: InvitableRole = rawRole;

    if (role === "admin" && org.role !== "owner") {
      throw new HttpError(403, "Only organization owners can invite admins.");
    }

    const rawToken = crypto.randomBytes(32).toString("hex");
    const tokenHash = crypto.createHash("sha256").update(rawToken, "utf8").digest("hex");

    const orgService = new OrganizationService(await createClient());
    let invitation;
    try {
      invitation = await orgService.createInvitation({
        orgId: org.id,
        email,
        role,
        tokenHash,
        invitedBy: user.id,
      });
    } catch (err) {
      if (err && typeof err === "object" && (err as { code?: string }).code === "23505") {
        throw new HttpError(409, "An active invitation already exists for this email.");
      }
      throw err;
    }

    const baseUrl = (process.env.NEXT_PUBLIC_PROJECT_URL || "").replace(/\/+$/, "");
    const inviteUrl = baseUrl
      ? `${baseUrl}/dashboard/settings?inviteToken=${encodeURIComponent(rawToken)}`
      : null;

    return NextResponse.json(
      {
        invitation,
        inviteToken: rawToken,
        inviteUrl,
      },
      { status: 201 }
    );
  } catch (error) {
    return errorResponse(error, "orgs:invitations:create");
  }
}

export async function DELETE(request: NextRequest) {
  try {
    await requireContext(["owner", "admin"]);
    const id = new URL(request.url).searchParams.get("id")?.trim() ?? "";
    if (!UUID_REGEX.test(id)) {
      throw new HttpError(400, "Invalid invitation id.");
    }

    await new OrganizationService(await createClient()).revokeInvitation(id);
    return NextResponse.json({ revoked: true }, { status: 200 });
  } catch (error) {
    return errorResponse(error, "orgs:invitations:delete");
  }
}
