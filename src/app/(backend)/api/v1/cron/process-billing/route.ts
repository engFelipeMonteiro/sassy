import { NextRequest, NextResponse } from "next/server";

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
    const outbox = await dispatchOutboxBatch({ limit: 25 }, { repo, supabase: supabaseAdminClient });
    const metrics = await repo.getOperationalMetrics();

    return NextResponse.json(
      {
        webhookRetry,
        outbox,
        metrics,
      },
      { status: 200 }
    );
  } catch (error) {
    return errorResponse(error, "cron:process-billing");
  }
}
