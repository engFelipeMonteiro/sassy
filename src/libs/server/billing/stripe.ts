import crypto from "node:crypto";

import Stripe from "stripe";

import { HttpError } from "@/libs/server/http";

import {
  CatalogPrice,
  ChangePlanResult,
  GatewayCapabilities,
  NormalizedEvent,
  NormalizedSubscription,
  PAID_PLANS,
  PaidPlan,
  PaymentGateway,
  StartSubscriptionInput,
  StartSubscriptionResult,
  SubscriptionStatus,
} from "./types";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function resolveLegacyPlan(product: Stripe.Product | Stripe.DeletedProduct | string | null): PaidPlan | null {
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

const toIso = (unix?: number | null) => (unix ? new Date(unix * 1000).toISOString() : null);

function isStripeNotFound(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { statusCode?: number; code?: string };
  return e.statusCode === 404 || e.code === "resource_missing";
}

function safeUuid(value: unknown): string | null {
  return typeof value === "string" && UUID_REGEX.test(value) ? value : null;
}

export class StripeGateway implements PaymentGateway {
  readonly id = "stripe" as const;
  readonly capabilities: GatewayCapabilities = {
    hostedCheckout: true,
    hostedPortal: true,
    inAppCancel: false,
    inAppPlanChange: false,
    invoiceLink: false,
    requiresTaxId: false,
    supportedMethods: ["card"],
  };

  private stripe: Stripe;
  private webhookSecret: string | undefined;

  constructor(options?: { secretKey?: string; webhookSecret?: string; client?: Stripe }) {
    if (options?.client) {
      this.stripe = options.client;
    } else {
      const secretKey = options?.secretKey ?? process.env.STRIPE_SECRET_KEY;
      if (!secretKey) throw new Error("Missing STRIPE_SECRET_KEY");
      this.stripe = new Stripe(secretKey, { apiVersion: "2025-08-27.basil" });
    }
    this.webhookSecret = options?.webhookSecret ?? process.env.STRIPE_WEBHOOK_SECRET;
  }

  async ensureCustomer({
    orgId,
    name,
    email,
    taxId,
  }: {
    orgId: string;
    name: string;
    email?: string;
    taxId?: string | null;
  }): Promise<string> {
    const hash = crypto
      .createHash("sha256")
      .update(`${name}:${email ?? ""}:${taxId ?? ""}`)
      .digest("hex")
      .slice(0, 8);

    const customer = await this.stripe.customers.create(
      {
        name,
        email,
        metadata: { orgId, ...(taxId ? { taxId } : {}) },
      },
      { idempotencyKey: `org-cust-${orgId}-${hash}` }
    );
    return customer.id;
  }

  async startSubscription({
    orgId,
    customerId,
    price,
    successUrl,
    cancelUrl,
    previousExternalRef,
  }: StartSubscriptionInput): Promise<StartSubscriptionResult> {
    if (!price.externalPriceId) {
      throw new HttpError(500, "Catalog price is missing Stripe external_price_id");
    }

    if (previousExternalRef && previousExternalRef.startsWith("cs_")) {
      try {
        const previousSession = await this.stripe.checkout.sessions.retrieve(previousExternalRef);
        if (previousSession.status === "complete") {
          throw new HttpError(409, "Checkout already completed; awaiting webhook confirmation.");
        }
        if (previousSession.status === "open") {
          await this.stripe.checkout.sessions.expire(previousExternalRef).catch((err) => {
            if (!isStripeNotFound(err)) throw err;
          });
        }
      } catch (err) {
        if (err instanceof HttpError) throw err;
        if (!isStripeNotFound(err)) throw err;
      }
    }

    const expiresAt = Math.floor(Date.now() / 1000) + 1800; // 30 minutes (Stripe official minimum)

    const session = await this.stripe.checkout.sessions.create({
      mode: "subscription",
      customer: customerId,
      client_reference_id: orgId,
      line_items: [{ price: price.externalPriceId, quantity: 1 }],
      success_url: successUrl,
      cancel_url: cancelUrl,
      expires_at: expiresAt,
      metadata: { orgId, planId: price.planId, planPriceId: price.id },
      subscription_data: {
        metadata: { orgId, planId: price.planId, planPriceId: price.id },
      },
    });

    if (!session.url) throw new Error("Stripe did not return a checkout URL");
    return { kind: "redirect", url: session.url, externalRef: session.id };
  }

  async cancelSubscription(externalId: string, opts: { atPeriodEnd: boolean }): Promise<void> {
    if (opts.atPeriodEnd) {
      await this.stripe.subscriptions.update(externalId, { cancel_at_period_end: true });
      return;
    }
    await this.stripe.subscriptions.cancel(externalId);
  }

  async resumeSubscription(externalId: string): Promise<void> {
    await this.stripe.subscriptions.update(externalId, { cancel_at_period_end: false });
  }

  async changePlan(
    externalId: string,
    newPrice: CatalogPrice,
    orgId: string
  ): Promise<ChangePlanResult> {
    if (!newPrice.externalPriceId) {
      throw new HttpError(500, "Target catalog price is missing Stripe external_price_id");
    }
    const sub = await this.stripe.subscriptions.retrieve(externalId);
    const firstItem = sub.items.data[0];
    if (!firstItem) {
      throw new HttpError(404, "Stripe subscription has no billable items");
    }

    await this.stripe.subscriptions.update(externalId, {
      items: [{ id: firstItem.id, price: newPrice.externalPriceId }],
      proration_behavior: "create_prorations",
      metadata: { orgId, planId: newPrice.planId, planPriceId: newPrice.id },
    });

    return { status: "applied", invoiceUrl: null };
  }

  async createPortal({ customerId, returnUrl }: { customerId: string; returnUrl: string }) {
    const portal = await this.stripe.billingPortal.sessions.create({
      customer: customerId,
      return_url: returnUrl,
    });
    return { url: portal.url };
  }

  async verifyWebhook(rawBody: string, headers: Headers): Promise<NormalizedEvent> {
    const sig = headers.get("stripe-signature");
    if (!sig || !this.webhookSecret) {
      throw new HttpError(401, "Missing Stripe signature or secret");
    }

    let event: Stripe.Event;
    try {
      event = this.stripe.webhooks.constructEvent(rawBody, sig, this.webhookSecret);
    } catch {
      throw new HttpError(401, "Invalid Stripe webhook signature");
    }

    let subscriptionId: string | null = null;
    let customerId: string | null = null;
    let externalReference: string | null = null;
    let isActivation = false;

    if (event.type === "checkout.session.completed") {
      const s = event.data.object as Stripe.Checkout.Session;
      if (s.mode === "subscription" && s.subscription) {
        subscriptionId = typeof s.subscription === "string" ? s.subscription : s.subscription.id;
        customerId = typeof s.customer === "string" ? s.customer : s.customer?.id ?? null;
        externalReference = s.client_reference_id ?? s.metadata?.orgId ?? null;
        isActivation = true;
      }
    } else if (event.type.startsWith("customer.subscription.")) {
      const s = event.data.object as Stripe.Subscription;
      subscriptionId = s.id;
      customerId = typeof s.customer === "string" ? s.customer : s.customer?.id ?? null;
      externalReference = s.metadata?.orgId ?? null;
      isActivation = event.type === "customer.subscription.created";
    } else if (event.type === "invoice.paid" || event.type === "invoice.payment_failed") {
      const inv = event.data.object as Stripe.Invoice & {
        subscription?: string | { id: string } | null;
      };
      const parentSub = inv.parent?.subscription_details?.subscription;
      const legacySub = inv.subscription;
      const subRef = parentSub ?? legacySub;
      if (subRef) {
        subscriptionId = typeof subRef === "string" ? subRef : subRef.id;
      }
      customerId = typeof inv.customer === "string" ? inv.customer : inv.customer?.id ?? null;
      externalReference = inv.parent?.subscription_details?.metadata?.orgId ?? null;
      isActivation = event.type === "invoice.paid" && inv.billing_reason === "subscription_create";
    }

    return {
      externalEventId: event.id,
      type: event.type,
      subscriptionId,
      customerId,
      externalReference,
      isActivation,
      rawPayload: event as unknown as Record<string, unknown>,
    };
  }

  async fetchSubscription(externalId: string): Promise<NormalizedSubscription | null> {
    let sub: Stripe.Subscription;
    try {
      sub = await this.stripe.subscriptions.retrieve(externalId, {
        expand: ["items.data.price.product"],
      });
    } catch (err) {
      if (isStripeNotFound(err)) return null;
      throw err;
    }

    const item = sub.items.data[0];
    if (!item) return null;

    // Since Stripe API 2025-03-31 the billing period lives on the subscription item.
    const period = item as unknown as {
      current_period_start?: number | null;
      current_period_end?: number | null;
    };

    const metaPlanId = typeof sub.metadata?.planId === "string" ? sub.metadata.planId.trim() : null;
    const planId = metaPlanId || resolveLegacyPlan(item.price.product);

    return {
      externalId: sub.id,
      externalCustomerId: typeof sub.customer === "string" ? sub.customer : sub.customer.id,
      externalPriceId: item.price.id,
      planId,
      planPriceId: safeUuid(sub.metadata?.planPriceId),
      status: mapStatus(sub.status),
      currentPeriodStart: toIso(period.current_period_start),
      currentPeriodEnd: toIso(period.current_period_end),
      cancelAtPeriodEnd: sub.cancel_at_period_end,
      pendingInvoiceUrl: null,
    };
  }
}
