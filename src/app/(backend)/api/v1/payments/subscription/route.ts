import { NextResponse } from "next/server";

import { requireContext } from "@/libs/server/context";
import { errorResponse } from "@/libs/server/http";
import { createClient } from "@/libs/supabase/server";
import SubscriptionService from "@/services/subscription";

/** Returns the subscription of the caller's active org (RLS-scoped read). */
export async function GET() {
  try {
    const { org, plan } = await requireContext();
    const supabase = await createClient();
    const subscription = await new SubscriptionService(supabase).getLatestForOrg(org.id);

    return NextResponse.json(
      {
        orgId: org.id,
        plan,
        status: subscription?.status ?? null,
        currentPeriodEnd: subscription?.current_period_end ?? null,
        cancelAtPeriodEnd: subscription?.cancel_at_period_end ?? false,
      },
      { status: 200 }
    );
  } catch (error) {
    return errorResponse(error, "subscription");
  }
}
