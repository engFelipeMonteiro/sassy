import { NextResponse } from "next/server";

import { requireContext } from "@/libs/server/context";
import { errorResponse, HttpError } from "@/libs/server/http";
import { stripe } from "@/libs/stripe";
import { supabaseServerClient } from "@/libs/supabase/server";
import PaymentService from "@/services/payment";
import SubscriptionService from "@/services/subscription";

/** Only owners/admins of the active org can open its billing portal. */
export async function POST() {
  try {
    const { org } = await requireContext(["owner", "admin"]);

    const customerId = await new SubscriptionService(supabaseServerClient).getOrgStripeCustomerId(org.id);
    if (!customerId) throw new HttpError(404, "No billing account for this organization");

    const portal = await new PaymentService(stripe).createBillingPortalSession(customerId);
    return NextResponse.json({ url: portal.url }, { status: 200 });
  } catch (error) {
    return errorResponse(error, "portal");
  }
}
