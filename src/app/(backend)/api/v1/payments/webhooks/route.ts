import { NextRequest, NextResponse } from "next/server";

import Stripe from "stripe";

import { FINISH_CHECKOUT_EMAIL } from "@/constants/finish-checkout-email";
import { resolvePlanFromProduct } from "@/libs/server/plans";
import { stripe } from "@/libs/stripe";
import { supabaseServerClient as supabase } from "@/libs/supabase/server";
import EmailService from "@/services/email";
import PaymentService from "@/services/payment";
import SubscriptionService from "@/services/subscription";

const endpointSecret = process.env.STRIPE_WEBHOOK_SECRET;

const toIso = (unix?: number | null) => (unix ? new Date(unix * 1000).toISOString() : null);

/**
 * The webhook is the ONLY writer of subscription state.
 * Stripe is treated as the source of truth: we always re-fetch the
 * subscription instead of trusting the event payload or checkout metadata.
 */
async function syncSubscription(
  paymentService: PaymentService,
  subscriptionService: SubscriptionService,
  subscriptionId: string
): Promise<{ orgId: string; plan: string; isNew: boolean } | null> {
  const sub: Stripe.Subscription = await paymentService.getSubscription(subscriptionId);
  const customerId = typeof sub.customer === "string" ? sub.customer : sub.customer.id;

  // Org is resolved from the customer we created and stored ourselves.
  const orgId = await subscriptionService.findOrgIdByCustomer(customerId);
  if (!orgId) {
    console.error(`[webhook] No org for customer ${customerId}`);
    return null;
  }

  const item = sub.items.data[0];
  const plan = item ? resolvePlanFromProduct(item.price.product) : null;
  if (!item || !plan) {
    console.error(`[webhook] Unknown price/product on subscription ${sub.id}`);
    return null;
  }

  const existing = await subscriptionService.getLatestForOrg(orgId);

  // Since Stripe API 2025-03-31 the period lives on the subscription item.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const periodSource = item as any;

  await subscriptionService.upsert({
    org_id: orgId,
    stripe_subscription_id: sub.id,
    stripe_price_id: item.price.id,
    plan,
    status: sub.status,
    current_period_start: toIso(periodSource.current_period_start),
    current_period_end: toIso(periodSource.current_period_end),
    cancel_at_period_end: sub.cancel_at_period_end,
  });

  return { orgId, plan, isNew: existing?.stripe_subscription_id !== sub.id };
}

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

export async function POST(req: NextRequest) {
  const sig = req.headers.get("stripe-signature");
  if (!sig || !endpointSecret) {
    return NextResponse.json({ error: "Missing signature" }, { status: 400 });
  }

  const paymentService = new PaymentService(stripe);
  const subscriptionService = new SubscriptionService(supabase);

  let event: Stripe.Event;
  try {
    event = paymentService.constructWebhookEvent(await req.text(), sig, endpointSecret);
  } catch {
    return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
  }

  // Idempotency: Stripe retries and may deliver duplicates.
  const firstTime = await subscriptionService.markEventProcessed(event.id, event.type).catch((e) => {
    console.error("[webhook] idempotency check failed", e);
    return null;
  });
  if (firstTime === null) return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  if (!firstTime) return NextResponse.json({ received: true, duplicate: true }, { status: 200 });

  try {
    switch (event.type) {
      case "checkout.session.completed": {
        const session = event.data.object as Stripe.Checkout.Session;
        if (session.mode !== "subscription" || !session.subscription) break;
        const subId = typeof session.subscription === "string" ? session.subscription : session.subscription.id;

        const result = await syncSubscription(paymentService, subscriptionService, subId);
        if (result?.isNew) {
          // Email failure must not make Stripe retry the whole event.
          await sendWelcomeEmail(result.orgId, result.plan).catch((e) =>
            console.error("[webhook] welcome email failed", e)
          );
        }
        break;
      }

      case "customer.subscription.created":
      case "customer.subscription.updated":
      case "customer.subscription.deleted":
      case "customer.subscription.paused":
      case "customer.subscription.resumed": {
        const sub = event.data.object as Stripe.Subscription;
        await syncSubscription(paymentService, subscriptionService, sub.id);
        break;
      }

      default:
        break;
    }

    return NextResponse.json({ received: true }, { status: 200 });
  } catch (error) {
    console.error("[webhook] handler failed", error);
    // Allow Stripe to retry this event.
    await subscriptionService.unmarkEvent(event.id).catch(() => undefined);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}
