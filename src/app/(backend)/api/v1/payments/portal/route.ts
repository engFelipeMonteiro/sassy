import { NextResponse } from "next/server";

import { getBillingProvider } from "@/libs/server/billing";
import { requireContext } from "@/libs/server/context";
import { errorResponse, HttpError } from "@/libs/server/http";
import { enforceRateLimit, limits } from "@/libs/server/rateLimit";
import { supabaseAdminClient } from "@/libs/supabase/admin";
import BillingRepository from "@/services/billing";

/** Only owners/admins of the active org can open its billing portal. */
export async function POST() {
  try {
    const { user, org } = await requireContext(["owner", "admin"]);
    await enforceRateLimit([limits.billingUser(user.id)], { mode: "fail-closed" });

    const repo = new BillingRepository(supabaseAdminClient);
    const subscription = await repo.getLatestSubscription(org.id);
    const provider = getBillingProvider(subscription?.provider);

    const customerId = await repo.getCustomerId(org.id, provider.id);
    if (!customerId) throw new HttpError(404, "No billing account for this organization");

    const portal = await provider.createPortal({
      customerId,
      returnUrl: `${process.env.NEXT_PUBLIC_PROJECT_URL}/dashboard/subscription`,
    });
    if (!portal) throw new HttpError(501, "Billing portal not available for this provider");

    return NextResponse.json({ url: portal.url }, { status: 200 });
  } catch (error) {
    return errorResponse(error, "portal");
  }
}
