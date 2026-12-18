import { NextRequest, NextResponse } from "next/server";

import { getPaymentGateway } from "@/libs/server/billing";
import { requireContext } from "@/libs/server/context";
import { errorResponse, HttpError, readJson, requireString } from "@/libs/server/http";
import { enforceRateLimit, limits } from "@/libs/server/rateLimit";
import { supabaseAdminClient } from "@/libs/supabase/admin";
import BillingRepository from "@/services/billing";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * In-app plan change for gateways with `inAppPlanChange: true` (`BIL-GW-01.3`, Decision 1A).
 */
export async function POST(request: NextRequest) {
  try {
    const { user, org } = await requireContext(["owner", "admin"]);
    await enforceRateLimit([limits.billingUser(user.id)], { mode: "fail-closed" });

    const body = await readJson<{ planPriceId?: unknown }>(request);
    const planPriceId = requireString(body.planPriceId, "planPriceId", 128);
    if (!UUID_REGEX.test(planPriceId)) {
      throw new HttpError(400, "planPriceId must be a valid UUID");
    }

    const repo = new BillingRepository(supabaseAdminClient);
    const sub = await repo.getLatestSubscription(org.id);

    if (!sub || !["active", "trialing", "incomplete"].includes(sub.status)) {
      throw new HttpError(409, "No active subscription found to change plans.");
    }

    if (sub.cancel_at_period_end) {
      throw new HttpError(409, "Resume your canceled subscription before changing plans.");
    }

    if (sub.plan_price_id === planPriceId) {
      throw new HttpError(400, "Organization is already on the selected plan.");
    }

    const gateway = getPaymentGateway(sub.provider);
    if (!gateway.capabilities.inAppPlanChange) {
      throw new HttpError(501, "Use the hosted billing portal to change plans with this provider.");
    }

    const targetPrice = await repo.getCatalogPriceById(planPriceId, { activeOnly: true });
    if (!targetPrice || targetPrice.provider !== gateway.id) {
      throw new HttpError(400, "Invalid or inactive target planPriceId");
    }

    const result = await gateway.changePlan(sub.external_subscription_id, targetPrice, org.id);

    return NextResponse.json(result, { status: 200 });
  } catch (error) {
    return errorResponse(error, "change-plan");
  }
}
