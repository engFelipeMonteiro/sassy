import { NextRequest } from "next/server";

import { handleBillingWebhook } from "@/libs/server/billing/webhook";

/** Canonical Asaas webhook route (`/api/v1/payments/webhooks/asaas`). */
export async function POST(req: NextRequest) {
  return handleBillingWebhook("asaas", req);
}
