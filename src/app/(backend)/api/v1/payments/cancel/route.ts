import { NextResponse } from "next/server";

import { getPaymentGateway } from "@/libs/server/billing";
import { requireContext } from "@/libs/server/context";
import { errorResponse, HttpError } from "@/libs/server/http";
import { enforceRateLimit, limits } from "@/libs/server/rateLimit";
import { supabaseAdminClient } from "@/libs/supabase/admin";
import BillingRepository from "@/services/billing";

/**
 * In-app subscription cancellation for gateways without a hosted customer portal (`BIL-GW-03.4`).
 * Overdue-debt check (`DELETE` vs `INACTIVE`) is always computed server-side inside the gateway.
 */
export async function POST() {
  try {
    const { user, org } = await requireContext(["owner", "admin"]);
    await enforceRateLimit([limits.billingUser(user.id)], { mode: "fail-closed" });

    const repo = new BillingRepository(supabaseAdminClient);
    const sub = await repo.getLatestSubscription(org.id);

    if (!sub || sub.status === "canceled") {
      throw new HttpError(409, "Organization has no active subscription to cancel.");
    }

    const gateway = getPaymentGateway(sub.provider);
    if (!gateway.capabilities.inAppCancel) {
      throw new HttpError(501, "Use the hosted billing portal to cancel with this provider.");
    }

    await gateway.cancelSubscription(sub.external_subscription_id, { atPeriodEnd: true });

    const updated = await gateway.fetchSubscription(sub.external_subscription_id);
    if (updated) {
      await repo.applySubscriptionSnapshot(org.id, sub.provider, {
        ...updated,
        planId: updated.planId ?? sub.plan,
        planPriceId: updated.planPriceId ?? sub.plan_price_id ?? null,
      });
    } else {
      await repo.applySubscriptionSnapshot(org.id, sub.provider, {
        externalId: sub.external_subscription_id,
        externalCustomerId: "",
        externalPriceId: sub.external_price_id,
        planId: sub.plan,
        planPriceId: sub.plan_price_id ?? null,
        status: "canceled",
        currentPeriodStart: sub.current_period_start,
        currentPeriodEnd: sub.current_period_end,
        cancelAtPeriodEnd: false,
        pendingInvoiceUrl: null,
      });
    }

    return NextResponse.json({ canceled: true }, { status: 200 });
  } catch (error) {
    return errorResponse(error, "cancel");
  }
}
