import { NextRequest, NextResponse } from "next/server";

import { getPaymentGateway } from "@/libs/server/billing";
import { AsaasGateway } from "@/libs/server/billing/asaas";
import { requireContext } from "@/libs/server/context";
import { errorResponse, HttpError, readJson, requireString } from "@/libs/server/http";
import { enforceRateLimit, limits } from "@/libs/server/rateLimit";
import { supabaseAdminClient } from "@/libs/supabase/admin";
import { createClient } from "@/libs/supabase/server";
import BillingRepository from "@/services/billing";
import { maskTaxId, normalizeTaxId } from "@/utils/taxId";

export async function GET() {
  try {
    const { org } = await requireContext(["owner", "admin"]);
    const profile = await new BillingRepository(await createClient()).getOrgBillingProfile(org.id);

    return NextResponse.json(
      {
        hasBillingProfile: Boolean(profile),
        taxIdType: profile?.tax_id_type ?? null,
        maskedTaxId: profile ? maskTaxId(profile.tax_id, profile.tax_id_type) : null,
      },
      { status: 200 }
    );
  } catch (error) {
    return errorResponse(error, "billing-profile:get");
  }
}

export async function PUT(request: NextRequest) {
  try {
    const { user, org } = await requireContext(["owner", "admin"]);
    await enforceRateLimit([limits.billingUser(user.id)], { mode: "fail-closed" });

    const body = await readJson<{ taxId?: unknown }>(request);
    const rawTaxId = requireString(body.taxId, "taxId", 32);
    const normalized = normalizeTaxId(rawTaxId);
    if (!normalized) {
      throw new HttpError(400, "CPF ou CNPJ inválido.");
    }

    const repo = new BillingRepository(supabaseAdminClient);
    await repo.upsertOrgBillingProfile(org.id, normalized.taxId, normalized.type, user.id);

    const asaasCustomerId = await repo.getCustomerId(org.id, "asaas");
    if (asaasCustomerId && process.env.ASAAS_API_KEY) {
      const gateway = getPaymentGateway("asaas");
      if (gateway instanceof AsaasGateway) {
        await gateway.updateCustomerTaxId(asaasCustomerId, normalized.taxId);
      }
    }

    return NextResponse.json(
      {
        hasBillingProfile: true,
        taxIdType: normalized.type,
        maskedTaxId: maskTaxId(normalized.taxId, normalized.type),
      },
      { status: 200 }
    );
  } catch (error) {
    return errorResponse(error, "billing-profile:put");
  }
}
