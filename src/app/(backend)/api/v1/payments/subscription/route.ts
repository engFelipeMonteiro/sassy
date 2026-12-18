import { NextResponse } from "next/server";

import { getPaymentGateway } from "@/libs/server/billing";
import { requireContext } from "@/libs/server/context";
import { errorResponse } from "@/libs/server/http";
import { createClient } from "@/libs/supabase/server";
import BillingRepository from "@/services/billing";

/**
 * Returns the subscription/trial state + gateway capabilities of the caller's active org (RLS-scoped read).
 * Never exposes `pendingInvoiceUrl` when `capabilities.invoiceLink === false` (BIL-UI-01.2).
 */
export async function GET() {
  try {
    const { org, plan } = await requireContext();
    const supabase = await createClient();
    const repo = new BillingRepository(supabase);

    const [subscription, billingProfile] = await Promise.all([
      repo.getLatestSubscription(org.id),
      repo.getOrgBillingProfile(org.id),
    ]);

    const gateway = getPaymentGateway(subscription?.provider);
    const capabilities = gateway.capabilities;

    let scheduledPlanId: string | null = null;
    if (subscription?.scheduled_plan_price_id) {
      const scheduledPrice = await repo.getCatalogPriceById(subscription.scheduled_plan_price_id, {
        activeOnly: false,
      });
      scheduledPlanId = scheduledPrice?.planId ?? null;
    }

    let hasPendingReplacement = false;
    if (subscription?.cancel_at_period_end) {
      const { count } = await supabase
        .from("subscriptions")
        .select("id", { count: "exact", head: true })
        .eq("org_id", org.id)
        .eq("status", "incomplete");
      hasPendingReplacement = (count ?? 0) > 0;
    }

    return NextResponse.json(
      {
        orgId: org.id,
        plan,
        trialEndsAt: org.trialEndsAt,
        provider: gateway.id,
        capabilities,
        status: subscription?.status ?? null,
        currentPeriodEnd: subscription?.current_period_end ?? null,
        cancelAtPeriodEnd: subscription?.cancel_at_period_end ?? false,
        pendingInvoiceUrl: capabilities.invoiceLink
          ? subscription?.pending_invoice_url ?? null
          : null,
        scheduledPlanId,
        hasPendingReplacement,
        hasBillingProfile: Boolean(billingProfile),
      },
      { status: 200 }
    );
  } catch (error) {
    return errorResponse(error, "subscription");
  }
}
