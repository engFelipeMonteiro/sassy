/**
 * Provider-agnostic billing port (`BIL-GW-01`).
 * Routes and domain services interact only with this contract;
 * Stripe, Asaas, etc. are adapters behind `PaymentGateway`.
 */

export type BillingProviderId = "stripe" | "asaas";

export const PAID_PLANS = ["starter", "creator", "pro"] as const;
export type PaidPlan = (typeof PAID_PLANS)[number];

export type PaymentMethod = "card" | "pix" | "boleto";

export type SubscriptionStatus =
  | "trialing"
  | "active"
  | "past_due"
  | "canceled"
  | "incomplete"
  | "paused";

export type GatewayCapabilities = {
  hostedCheckout: boolean;
  hostedPortal: boolean;
  inAppCancel: boolean;
  inAppPlanChange: boolean;
  invoiceLink: boolean;
  requiresTaxId: boolean;
  supportedMethods: readonly PaymentMethod[];
};

export type CatalogPrice = {
  id: string;
  planId: string;
  planName: string;
  provider: BillingProviderId;
  interval: "month" | "year";
  currency: string;
  amountMinor: number;
  externalPriceId: string | null;
  active?: boolean;
};

export type NormalizedEvent = {
  externalEventId: string;
  type: string;
  subscriptionId: string | null;
  customerId: string | null;
  externalReference: string | null;
  isActivation: boolean;
  paymentId?: string | null;
  rawPayload: Record<string, unknown>;
};

export type NormalizedSubscription = {
  externalId: string;
  externalCustomerId: string;
  externalPriceId: string | null;
  planId: string | null;
  planPriceId: string | null;
  status: SubscriptionStatus;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  pendingInvoiceUrl: string | null;
  inactivationReason?: "dunning" | "user_cancel" | null;
  scheduledPlanPriceId?: string | null;
  pendingUpgradePaymentId?: string | null;
  pendingUpgradePriceId?: string | null;
};

export type StartSubscriptionResult =
  | { kind: "redirect"; url: string; externalRef: string }
  | { kind: "pending_invoice"; externalSubscriptionId: string; invoiceUrl: string };

export type ChangePlanResult = {
  status: "applied" | "scheduled" | "pending_upgrade_payment";
  invoiceUrl: string | null;
};

export type StartSubscriptionInput = {
  orgId: string;
  customerId: string;
  price: CatalogPrice;
  paymentMethod?: PaymentMethod;
  successUrl: string;
  cancelUrl: string;
  previousExternalRef?: string | null;
  trialEndsAt?: string | null;
  overrideNextDueDate?: string | null;
};

export interface PaymentGateway {
  readonly id: BillingProviderId;
  readonly capabilities: GatewayCapabilities;

  ensureCustomer(input: {
    orgId: string;
    name: string;
    email?: string;
    taxId?: string | null;
  }): Promise<string>;

  updateCustomerTaxId?(customerId: string, taxId: string): Promise<void>;

  startSubscription(input: StartSubscriptionInput): Promise<StartSubscriptionResult>;

  cancelSubscription(externalId: string, opts: { atPeriodEnd: boolean }): Promise<void>;

  resumeSubscription?(externalId: string): Promise<void>;

  changePlan(externalId: string, newPrice: CatalogPrice, orgId: string): Promise<ChangePlanResult>;

  createPortal?(input: { customerId: string; returnUrl: string }): Promise<{ url: string }>;

  /** Verifies authenticity from raw payload + headers (throws 401 HttpError on invalid signature/token). */
  verifyWebhook(rawBody: string, headers: Headers): Promise<NormalizedEvent>;

  /** Source of truth: re-fetch subscription state instead of trusting webhook payloads blindly. */
  fetchSubscription(externalId: string): Promise<NormalizedSubscription | null>;
}
