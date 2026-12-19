import Stripe from "stripe";

import {
  BillingPrice,
  BillingProvider,
  NormalizedEvent,
  NormalizedSubscription,
  PAID_PLANS,
  PaidPlan,
  SubscriptionStatus,
} from "./types";

function resolvePlan(product: Stripe.Product | Stripe.DeletedProduct | string | null): PaidPlan | null {
  if (!product || typeof product === "string" || product.deleted) return null;
  const candidates = [product.metadata?.plan, product.name.split(" - ")[1]];
  for (const c of candidates) {
    const v = c?.toLowerCase();
    if (v && (PAID_PLANS as readonly string[]).includes(v)) return v as PaidPlan;
  }
  return null;
}

function mapStatus(status: Stripe.Subscription.Status): SubscriptionStatus {
  switch (status) {
    case "active":
    case "trialing":
    case "past_due":
    case "canceled":
    case "paused":
    case "incomplete":
      return status;
    case "unpaid":
      return "past_due";
    case "incomplete_expired":
      return "canceled";
    default:
      return "incomplete";
  }
}

function toPrice(price: Stripe.Price): BillingPrice | null {
  const plan = resolvePlan(price.product);
  const interval = price.recurring?.interval;
  if (!price.active || !plan || (interval !== "month" && interval !== "year")) return null;
  const product = price.product as Stripe.Product;
  return {
    id: price.id,
    plan,
    productName: product.name,
    description: product.description,
    interval,
    amount: ((price.unit_amount ?? 0) / 100).toFixed(0),
    currency: price.currency,
  };
}

const toIso = (unix?: number | null) => (unix ? new Date(unix * 1000).toISOString() : null);

export class StripeBillingProvider implements BillingProvider {
  readonly id = "stripe" as const;
  private stripe: Stripe;

  constructor(secretKey = process.env.STRIPE_SECRET_KEY, private webhookSecret = process.env.STRIPE_WEBHOOK_SECRET) {
    if (!secretKey) throw new Error("Missing STRIPE_SECRET_KEY");
    this.stripe = new Stripe(secretKey, { apiVersion: "2025-08-27.basil" });
  }

  async listPrices(): Promise<BillingPrice[]> {
    const prices = await this.stripe.prices.list({ active: true, type: "recurring", expand: ["data.product"], limit: 100 });
    return prices.data.map(toPrice).filter((p): p is BillingPrice => p !== null);
  }

  async getPrice(priceId: string): Promise<BillingPrice | null> {
    try {
      return toPrice(await this.stripe.prices.retrieve(priceId, { expand: ["product"] }));
    } catch {
      return null;
    }
  }

  async createCustomer({ orgId, name, email, cnpj }: { orgId: string; name: string; email?: string; cnpj?: string | null }) {
    const customer = await this.stripe.customers.create(
      { name, email, metadata: { orgId, ...(cnpj ? { cnpj } : {}) } },
      { idempotencyKey: `org-customer-${orgId}` }
    );
    return customer.id;
  }

  async createCheckout({ orgId, customerId, price, successUrl, cancelUrl }: Parameters<BillingProvider["createCheckout"]>[0]) {
    const session = await this.stripe.checkout.sessions.create({
      mode: "subscription",
      customer: customerId,
      client_reference_id: orgId,
      line_items: [{ price: price.id, quantity: 1 }],
      success_url: successUrl,
      cancel_url: cancelUrl,
      metadata: { orgId, plan: price.plan },
      subscription_data: { metadata: { orgId, plan: price.plan } },
    });
    if (!session.url) throw new Error("Stripe did not return a checkout URL");
    return { url: session.url };
  }

  async createPortal({ customerId, returnUrl }: { customerId: string; returnUrl: string }) {
    const portal = await this.stripe.billingPortal.sessions.create({ customer: customerId, return_url: returnUrl });
    return { url: portal.url };
  }

  async parseWebhook(request: Request): Promise<NormalizedEvent> {
    const sig = request.headers.get("stripe-signature");
    if (!sig || !this.webhookSecret) throw new Error("Missing Stripe signature or secret");

    const event = this.stripe.webhooks.constructEvent(await request.text(), sig, this.webhookSecret);

    let subscriptionId: string | null = null;
    let isActivation = false;

    if (event.type === "checkout.session.completed") {
      const s = event.data.object as Stripe.Checkout.Session;
      if (s.mode === "subscription" && s.subscription) {
        subscriptionId = typeof s.subscription === "string" ? s.subscription : s.subscription.id;
        isActivation = true;
      }
    } else if (event.type.startsWith("customer.subscription.")) {
      subscriptionId = (event.data.object as Stripe.Subscription).id;
    }

    return { externalEventId: event.id, type: event.type, subscriptionId, isActivation };
  }

  async getSubscription(subscriptionId: string): Promise<NormalizedSubscription | null> {
    const sub = await this.stripe.subscriptions.retrieve(subscriptionId, { expand: ["items.data.price.product"] });
    const item = sub.items.data[0];
    const plan = item ? resolvePlan(item.price.product) : null;
    if (!item || !plan) return null;

    // Since API 2025-03-31 the billing period lives on the subscription item.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const period = item as any;

    return {
      externalId: sub.id,
      externalCustomerId: typeof sub.customer === "string" ? sub.customer : sub.customer.id,
      externalPriceId: item.price.id,
      plan,
      status: mapStatus(sub.status),
      currentPeriodStart: toIso(period.current_period_start),
      currentPeriodEnd: toIso(period.current_period_end),
      cancelAtPeriodEnd: sub.cancel_at_period_end,
    };
  }
}
