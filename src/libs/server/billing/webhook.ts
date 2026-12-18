import { NextResponse } from "next/server";

import { FINISH_CHECKOUT_EMAIL } from "@/constants/finish-checkout-email";
import { supabaseServerClient as supabase } from "@/libs/supabase/server";
import BillingRepository from "@/services/billing";
import EmailService from "@/services/email";

import { getBillingProvider } from "./index";
import { BillingProviderId, NormalizedEvent } from "./types";

async function sendWelcomeEmail(orgId: string, plan: string) {
  const { data: owner } = await supabase
    .from("memberships")
    .select("user_id")
    .eq("org_id", orgId)
    .eq("role", "owner")
    .limit(1)
    .maybeSingle();
  if (!owner) return;

  const { data } = await supabase.auth.admin.getUserById(owner.user_id);
  const email = data?.user?.email;
  if (!email) return;

  await new EmailService().sendEmail({
    from: "Sassy - Powerful Micro-SaaS",
    to: [email],
    subject: "Welcome to Sassy!",
    text: "Welcome to Sassy! Your subscription has been activated.",
    html: FINISH_CHECKOUT_EMAIL.replace("{plan}", plan),
  });
}

/**
 * Shared webhook pipeline for every provider:
 * verify → idempotency → re-fetch subscription → resolve org by our own
 * customer mapping → upsert. The webhook is the ONLY writer of subscriptions.
 */
export async function handleBillingWebhook(providerId: BillingProviderId, request: Request): Promise<NextResponse> {
  const provider = getBillingProvider(providerId);
  const repo = new BillingRepository(supabase);

  let event: NormalizedEvent;
  try {
    event = await provider.parseWebhook(request);
  } catch {
    return NextResponse.json({ error: "Invalid webhook" }, { status: 400 });
  }

  let firstTime: boolean;
  try {
    firstTime = await repo.markEventProcessed(providerId, event.externalEventId, event.type);
  } catch (e) {
    console.error("[webhook] idempotency check failed", e);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
  if (!firstTime) return NextResponse.json({ received: true, duplicate: true }, { status: 200 });

  try {
    if (event.subscriptionId) {
      const sub = await provider.getSubscription(event.subscriptionId);
      if (!sub) {
        console.error(`[webhook:${providerId}] unknown plan/price on subscription ${event.subscriptionId}`);
      } else {
        const orgId = await repo.findOrgByCustomer(providerId, sub.externalCustomerId);
        if (!orgId) {
          console.error(`[webhook:${providerId}] no org for customer ${sub.externalCustomerId}`);
        } else {
          const previous = await repo.getLatestSubscription(orgId);
          await repo.upsertSubscription(orgId, providerId, sub);

          const isNew = previous?.external_subscription_id !== sub.externalId;
          if (event.isActivation && isNew) {
            await sendWelcomeEmail(orgId, sub.plan).catch((e) => console.error("[webhook] welcome email failed", e));
          }
        }
      }
    }
    return NextResponse.json({ received: true }, { status: 200 });
  } catch (error) {
    console.error(`[webhook:${providerId}] handler failed`, error);
    await repo.unmarkEvent(providerId, event.externalEventId).catch(() => undefined);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}
