import { NextRequest, NextResponse } from "next/server";

import { checkAsaasWebhookHealth } from "@/libs/server/billing/asaasMonitor";
import { runBillingReconciliation } from "@/libs/server/billing/reconcile";
import { requireCronSecret } from "@/libs/server/cronAuth";
import { errorResponse } from "@/libs/server/http";
import { supabaseAdminClient } from "@/libs/supabase/admin";
import BillingRepository from "@/services/billing";

export async function POST(request: NextRequest) {
  try {
    requireCronSecret(request);

    const repo = new BillingRepository(supabaseAdminClient);
    const reconcile = await runBillingReconciliation({ repo, supabase: supabaseAdminClient });
    const asaasHealth = await checkAsaasWebhookHealth({ supabase: supabaseAdminClient }).catch((err) => {
      console.error("[cron:reconcile-billing] asaas webhook check failed", err);
      return null;
    });
    const metrics = await repo.getOperationalMetrics();

    return NextResponse.json({ reconcile, asaasHealth, metrics }, { status: 200 });
  } catch (error) {
    return errorResponse(error, "cron:reconcile-billing");
  }
}
