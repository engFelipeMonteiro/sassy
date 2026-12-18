import { NextRequest, NextResponse } from "next/server";

import { requireContext } from "@/libs/server/context";
import { errorResponse, HttpError, readJson, requireString } from "@/libs/server/http";
import { enforceRateLimit, limits } from "@/libs/server/rateLimit";
import { createClient } from "@/libs/supabase/server";
import OrganizationService from "@/services/organization";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function mapTransferError(err: unknown): HttpError | null {
  if (!err || typeof err !== "object") return null;
  const code = (err as { code?: string }).code;
  const msg = (err as { message?: string }).message ?? "";
  if (code === "P0002") return new HttpError(404, msg || "Target user is not a member of this organization.");
  if (code === "42501") return new HttpError(403, msg || "Only an owner can transfer ownership.");
  if (code === "22023") return new HttpError(400, msg || "Invalid target owner.");
  return null;
}

export async function POST(request: NextRequest) {
  try {
    const { user, org } = await requireContext(["owner"]);
    await enforceRateLimit([limits.billingUser(user.id)], { mode: "fail-closed" });

    const body = await readJson<{ newOwnerId?: unknown }>(request);
    const newOwnerId = requireString(body.newOwnerId, "newOwnerId", 64);
    if (!UUID_REGEX.test(newOwnerId)) {
      throw new HttpError(400, "newOwnerId must be a valid UUID");
    }

    try {
      await new OrganizationService(await createClient()).transferOwnership(org.id, newOwnerId);
    } catch (err) {
      const mapped = mapTransferError(err);
      if (mapped) throw mapped;
      throw err;
    }

    return NextResponse.json({ transferred: true, orgId: org.id, newOwnerId }, { status: 200 });
  } catch (error) {
    return errorResponse(error, "orgs:transfer-ownership");
  }
}
