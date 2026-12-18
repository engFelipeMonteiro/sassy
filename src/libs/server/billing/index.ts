import { StripeBillingProvider } from "./stripe";
import { BillingProvider, BillingProviderId } from "./types";

export * from "./types";

const factories: Record<BillingProviderId, (() => BillingProvider) | undefined> = {
  stripe: () => new StripeBillingProvider(),
  asaas: undefined, // see docs/billing-providers.md
};

const cache = new Map<BillingProviderId, BillingProvider>();

export function getBillingProvider(id?: BillingProviderId): BillingProvider {
  const providerId = id ?? ((process.env.BILLING_PROVIDER as BillingProviderId) || "stripe");
  const factory = factories[providerId];
  if (!factory) throw new Error(`Billing provider not configured: ${providerId}`);

  let provider = cache.get(providerId);
  if (!provider) {
    provider = factory();
    cache.set(providerId, provider);
  }
  return provider;
}
