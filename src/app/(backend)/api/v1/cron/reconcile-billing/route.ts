import { NextRequest, NextResponse } from "next/server";

import { runBillingReconciliation } from "@/libs/server/billing/reconcile";
import { requireCronSecret } from "@/libs/server/cronAuth";
import { errorResponse } from "@/libs/server/http";
import { supabaseAdminClient } from "@/libs/supabase/admin";
import BillingRepository from "@/services/billing";

export async function POST(request: NextRequest) {
  try {
    requireCronSecret(request);

    const repo = new BillingRepository(supabaseAdminClient);
    const result = await runBillingReconciliation({ repo, supabase: supabaseAdminClient });
    const metrics = await repo.getOperationalMetrics();

    return NextResponse.json({ reconcile: result, metrics }, { status: 200 });
  } catch (error) {
    return errorResponse(error, "cron:reconcile-billing");
  }
}
