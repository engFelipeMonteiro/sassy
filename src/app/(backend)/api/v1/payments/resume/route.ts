import { NextResponse } from "next/server";

import { getPaymentGateway } from "@/libs/server/billing";
import { requireContext } from "@/libs/server/context";
import { errorResponse, HttpError } from "@/libs/server/http";
import { enforceRateLimit, limits } from "@/libs/server/rateLimit";
import { supabaseAdminClient } from "@/libs/supabase/admin";
import BillingRepository from "@/services/billing";

/**
 * Reverses a scheduled period-end cancellation when the current paid period is still active (`BIL-GW-02.2`).
 */
export async function POST() {
  try {
    const { user, org } = await requireContext(["owner", "admin"]);
    await enforceRateLimit([limits.billingUser(user.id)], { mode: "fail-closed" });

    const repo = new BillingRepository(supabaseAdminClient);
    const sub = await repo.getLatestSubscription(org.id);

    const periodValid =
      sub?.status === "active" &&
      sub.cancel_at_period_end === true &&
      (!sub.current_period_end || Date.parse(sub.current_period_end) > Date.now());

    if (!sub || !periodValid) {
      throw new HttpError(409, "No active subscription scheduled for cancellation to resume.");
    }

    const gateway = getPaymentGateway(sub.provider);
    if (!gateway.resumeSubscription) {
      throw new HttpError(501, "Subscription resumption not supported for this provider yet");
    }

    await gateway.resumeSubscription(sub.external_subscription_id);

    const updated = await gateway.fetchSubscription(sub.external_subscription_id);
    if (updated) {
      await repo.applySubscriptionSnapshot(org.id, sub.provider, {
        ...updated,
        planId: updated.planId ?? sub.plan,
        planPriceId: updated.planPriceId ?? sub.plan_price_id ?? null,
      });
    }

    return NextResponse.json({ resumed: true }, { status: 200 });
  } catch (error) {
    return errorResponse(error, "resume");
  }
}
