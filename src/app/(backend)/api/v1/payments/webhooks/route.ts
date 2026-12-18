import { NextRequest } from "next/server";

import { handleBillingWebhook } from "@/libs/server/billing/webhook";

/**
 * Stripe webhook (kept at this path for `pnpm stripe:listen`).
 * Other providers get their own route calling handleBillingWebhook("<id>", req),
 * e.g. app/(backend)/api/v1/payments/webhooks/asaas/route.ts
 */
export async function POST(req: NextRequest) {
  return handleBillingWebhook("stripe", req);
}
