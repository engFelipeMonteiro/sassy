import { NextRequest, NextResponse } from "next/server";

import { getBillingProvider } from "@/libs/server/billing";
import { requireContext } from "@/libs/server/context";
import { errorResponse, HttpError, readJson, requireString } from "@/libs/server/http";
import { enforceRateLimit, limits } from "@/libs/server/rateLimit";
import { supabaseAdminClient } from "@/libs/supabase/admin";
import BillingRepository from "@/services/billing";

/**
 * Body: { priceId } — nothing else is trusted from the client.
 * Org, plan, customer and redirect URLs are all derived server-side.
 */
export async function POST(request: NextRequest) {
  try {
    const { user, org } = await requireContext(["owner", "admin"]);
    await enforceRateLimit([limits.billingUser(user.id)], { mode: "fail-closed" });
    const body = await readJson<{ priceId?: unknown }>(request);
    const priceId = requireString(body.priceId, "priceId", 255);

    const provider = getBillingProvider();
    const repo = new BillingRepository(supabaseAdminClient);

    const price = await provider.getPrice(priceId);
    if (!price) throw new HttpError(400, "Invalid price");

    const current = await repo.getLatestSubscription(org.id);
    if (current && ["active", "trialing", "past_due"].includes(current.status)) {
      throw new HttpError(409, "Organization already has a subscription. Use the billing portal to change plans.");
    }

    let customerId = await repo.getCustomerId(org.id, provider.id);
    if (!customerId) {
      const created = await provider.createCustomer({ orgId: org.id, name: org.name, email: user.email, cnpj: org.cnpj });
      customerId = await repo.saveCustomerId(org.id, provider.id, created);
    }

    const baseUrl = process.env.NEXT_PUBLIC_PROJECT_URL;
    if (!baseUrl) throw new Error("Missing NEXT_PUBLIC_PROJECT_URL");

    const { url } = await provider.createCheckout({
      orgId: org.id,
      customerId,
      price,
      successUrl: `${baseUrl}/payments?status=success`,
      cancelUrl: `${baseUrl}/payments?status=cancel`,
    });

    return NextResponse.json({ url }, { status: 200 });
  } catch (error) {
    return errorResponse(error, "checkout");
  }
}
