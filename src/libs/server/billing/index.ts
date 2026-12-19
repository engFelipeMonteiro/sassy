import { AsaasGateway } from "./asaas";
import { StripeGateway } from "./stripe";
import { BillingProviderId, PaymentGateway } from "./types";

export * from "./types";

const factories: Record<BillingProviderId, () => PaymentGateway> = {
  stripe: () => new StripeGateway(),
  asaas: () => new AsaasGateway(),
};

const cache = new Map<BillingProviderId, PaymentGateway>();

export function getPaymentGateway(id?: BillingProviderId): PaymentGateway {
  const providerId = id ?? ((process.env.BILLING_PROVIDER as BillingProviderId) || "stripe");
  const factory = factories[providerId];
  if (!factory) {
    throw new Error(`Payment gateway not configured: ${providerId}`);
  }

  let gateway = cache.get(providerId);
  if (!gateway) {
    gateway = factory();
    cache.set(providerId, gateway);
  }
  return gateway;
}

/** @deprecated Prefer `getPaymentGateway` */
export const getBillingProvider = getPaymentGateway;

export function resetPaymentGatewayCache(): void {
  cache.clear();
}
