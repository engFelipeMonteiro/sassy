/**
 * Provider-agnostic billing contract. The app (routes, DB) only talks to
 * this interface; each payment provider (Stripe, Asaas, ...) is an adapter.
 */

export type BillingProviderId = "stripe" | "asaas";

export const PAID_PLANS = ["starter", "creator", "pro"] as const;
export type PaidPlan = (typeof PAID_PLANS)[number];

export type SubscriptionStatus =
  | "trialing"
  | "active"
  | "past_due"
  | "canceled"
  | "incomplete"
  | "paused";

export type BillingPrice = {
  id: string;
  plan: PaidPlan;
  productName: string;
  description: string | null;
  interval: "month" | "year";
  /** Major units as string, e.g. "29" */
  amount: string;
  currency: string;
};

export type NormalizedSubscription = {
  externalId: string;
  externalCustomerId: string;
  externalPriceId: string;
  plan: PaidPlan;
  status: SubscriptionStatus;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
};

export type NormalizedEvent = {
  externalEventId: string;
  type: string;
  /** Subscription to (re)sync from the provider, if the event concerns one. */
  subscriptionId: string | null;
  /** True for the first successful payment of a new subscription. */
  isActivation: boolean;
};

export interface BillingProvider {
  readonly id: BillingProviderId;

  listPrices(): Promise<BillingPrice[]>;

  /** Returns the price only if it is active, recurring and maps to a known plan. */
  getPrice(priceId: string): Promise<BillingPrice | null>;

  createCustomer(input: { orgId: string; name: string; email?: string; cnpj?: string | null }): Promise<string>;

  /** Returns a URL to redirect the user to. */
  createCheckout(input: {
    orgId: string;
    customerId: string;
    price: BillingPrice;
    successUrl: string;
    cancelUrl: string;
  }): Promise<{ url: string }>;

  /** Self-service management page, if the provider offers one. */
  createPortal(input: { customerId: string; returnUrl: string }): Promise<{ url: string } | null>;

  /** Verifies authenticity and normalizes. Throws on invalid signature/token. */
  parseWebhook(request: Request): Promise<NormalizedEvent>;

  /** Source of truth: always re-fetch instead of trusting webhook payloads. */
  getSubscription(subscriptionId: string): Promise<NormalizedSubscription | null>;
}
