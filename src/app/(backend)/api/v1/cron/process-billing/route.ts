import { NextRequest, NextResponse } from "next/server";

import { checkAsaasWebhookHealth } from "@/libs/server/billing/asaasMonitor";
import { dispatchOutboxBatch } from "@/libs/server/billing/outbox";
import { retryFailedBillingEvents } from "@/libs/server/billing/webhook";
import { requireCronSecret } from "@/libs/server/cronAuth";
import { errorResponse } from "@/libs/server/http";
import { supabaseAdminClient } from "@/libs/supabase/admin";
import BillingRepository from "@/services/billing";

export async function POST(request: NextRequest) {
  try {
    requireCronSecret(request);

    const repo = new BillingRepository(supabaseAdminClient);
    const webhookRetry = await retryFailedBillingEvents({ limit: 25 }, { repo, supabase: supabaseAdminClient });
    const asaasHealth = await checkAsaasWebhookHealth({ supabase: supabaseAdminClient }).catch((err) => {
      console.error("[cron:process-billing] asaas webhook check failed", err);
      return null;
    });
    const outbox = await dispatchOutboxBatch({ limit: 25 }, { repo, supabase: supabaseAdminClient });
    const metrics = await repo.getOperationalMetrics();

    return NextResponse.json(
      {
        webhookRetry,
        outbox,
        asaasHealth,
        metrics,
      },
      { status: 200 }
    );
  } catch (error) {
    return errorResponse(error, "cron:process-billing");
  }
}
