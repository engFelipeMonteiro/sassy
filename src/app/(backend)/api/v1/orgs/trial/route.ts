import { NextRequest, NextResponse } from "next/server";

import { lookupCnpj } from "@/libs/server/cnpjLookup";
import { requireContext } from "@/libs/server/context";
import { errorResponse, HttpError, readJson, requireString } from "@/libs/server/http";
import { enforceRateLimit, limits } from "@/libs/server/rateLimit";
import { supabaseAdminClient } from "@/libs/supabase/admin";
import { normalizeCnpj } from "@/utils/cnpj";

const MESSAGES: Record<string, [number, string]> = {
  cnpj_already_used: [409, "This CNPJ has already been used for a trial"],
  org_already_has_trial: [409, "This organization already has a trial"],
  window_expired: [410, "The trial must be activated within 7 days of creating the organization"],
  org_not_found: [404, "Organization not found"],
};

/**
 * POST { cnpj } — activates the 7-day trial for the active org.
 * One trial per CNPJ, ever; the CNPJ must exist and be ATIVA in the registry.
 */
export async function POST(request: NextRequest) {
  try {
    const { user, org } = await requireContext(["owner", "admin"]);
    await enforceRateLimit([limits.trialUser(user.id), limits.trialOrg(org.id)], {
      mode: "fail-closed",
    });

    const body = await readJson(request);
    const cnpj = normalizeCnpj(requireString(body.cnpj, "cnpj", 32));
    if (!cnpj) throw new HttpError(400, "Invalid CNPJ");

    const info = await lookupCnpj(cnpj).catch((e) => {
      console.error("[trial] CNPJ lookup error", e);
      throw new HttpError(503, "CNPJ lookup unavailable, please try again later");
    });
    if (!info) throw new HttpError(404, "CNPJ not found");
    if (!info.active) throw new HttpError(422, "CNPJ is not active");

    const { data, error } = await supabaseAdminClient.rpc("claim_trial", {
      p_org_id: org.id,
      p_cnpj: cnpj,
      p_legal_name: info.legalName,
    });
    if (error) throw error;

    if (data !== "granted") {
      const [status, message] = MESSAGES[data as string] ?? [400, "Trial not available"];
      throw new HttpError(status, message);
    }

    return NextResponse.json({ status: "granted", legalName: info.legalName }, { status: 200 });
  } catch (error) {
    return errorResponse(error, "orgs/trial");
  }
}
