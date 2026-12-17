import { NextRequest, NextResponse } from "next/server";

import { HAS_FREE_TRIAL } from "@/constants/has-free-trial";
import { requireContext } from "@/libs/server/context";
import { errorResponse, HttpError, readJson, requireString } from "@/libs/server/http";
import { clientIp, enforceRateLimit, limits } from "@/libs/server/rateLimit";
import { resolvePlanFromProduct } from "@/libs/server/plans";
import { stripe } from "@/libs/stripe";
import { supabaseServerClient } from "@/libs/supabase/server";
import PaymentService from "@/services/payment";
import SubscriptionService from "@/services/subscription";

/**
 * Body: { priceId }  — nothing else is trusted from the client.
 * Org, plan, customer, trial and redirect URLs are all derived server-side.
 */
export async function POST(request: NextRequest) {
  try {
    const { user, org } = await requireContext(["owner", "admin"]);
    await enforceRateLimit(limits.billingUser(user.id));
    const body = await readJson<{ priceId?: unknown }>(request);
    const priceId = requireString(body.priceId, "priceId", 255);

    const paymentService = new PaymentService(stripe);
    const subscriptionService = new SubscriptionService(supabaseServerClient);

    const price = await paymentService.getActiveRecurringPrice(priceId);
    const plan = price ? resolvePlanFromProduct(price.product) : null;
    if (!price || !plan) throw new HttpError(400, "Invalid price");

    const current = await subscriptionService.getLatestForOrg(org.id);
    if (current && ["active", "trialing", "past_due"].includes(current.status)) {
      throw new HttpError(409, "Organization already has a subscription. Use the billing portal to change plans.");
    }

    let customerId = await subscriptionService.getOrgStripeCustomerId(org.id);
    if (!customerId) {
      const customer = await paymentService.createCustomer(org.id, org.name, user.email);
      await subscriptionService.setOrgStripeCustomerId(org.id, customer.id);
      customerId = (await subscriptionService.getOrgStripeCustomerId(org.id)) ?? customer.id;
    }

    const baseUrl = process.env.NEXT_PUBLIC_PROJECT_URL;
    if (!baseUrl) throw new Error("Missing NEXT_PUBLIC_PROJECT_URL");

    const freeTrialDays = HAS_FREE_TRIAL ? Number(String(HAS_FREE_TRIAL).split("d")[0]) || 0 : 0;

    const session = await paymentService.createCheckoutSession({
      price,
      plan,
      orgId: org.id,
      customerId,
      origin: baseUrl,
      freeTrialDays,
    });

    return NextResponse.json({ id: session.id }, { status: 200 });
  } catch (error) {
    return errorResponse(error, "checkout");
  }
}
