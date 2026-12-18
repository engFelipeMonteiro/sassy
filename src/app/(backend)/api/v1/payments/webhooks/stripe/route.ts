import { NextRequest } from "next/server";

import { handleBillingWebhook } from "@/libs/server/billing/webhook";

/** Canonical Stripe webhook route (`/api/v1/payments/webhooks/stripe`). */
export async function POST(req: NextRequest) {
  return handleBillingWebhook("stripe", req);
}
