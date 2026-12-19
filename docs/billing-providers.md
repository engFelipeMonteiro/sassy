# Billing providers

The app never talks to a payment provider directly. Everything goes through
`BillingProvider` (`src/libs/server/billing/types.ts`). The database stores only
`provider` + external ids, so switching or adding providers needs no schema change
beyond adding the value to the `billing_provider` enum.

## Adding Asaas (or another provider)

1. **Adapter**: create `src/libs/server/billing/asaas.ts` implementing `BillingProvider`:
   - `listPrices` / `getPrice`: Asaas has no price catalog; keep a server-side map
     (e.g. `ASAAS_PRICES = { "asaas_starter_month": { plan: "starter", value: 49, cycle: "MONTHLY" } }`)
     and use those keys as `priceId`.
   - `createCustomer`: `POST /v3/customers` with `name`, `cpfCnpj` (use `org.cnpj`), `externalReference = orgId`.
   - `createCheckout`: `POST /v3/subscriptions` (or a payment link) and return the
     invoice/checkout URL.
   - `createPortal`: Asaas has no hosted portal → return `null` (the UI hides the button / route returns 501).
   - `parseWebhook`: check the `asaas-access-token` header against `ASAAS_WEBHOOK_TOKEN`;
     use the event `id` as `externalEventId`; set `subscriptionId` from `payment.subscription`
     or `subscription.id`; `isActivation` on the first `PAYMENT_CONFIRMED`/`PAYMENT_RECEIVED`.
   - `getSubscription`: `GET /v3/subscriptions/{id}` and map status
     (`ACTIVE` → `active`, `INACTIVE`/`EXPIRED` → `canceled`, overdue payments → `past_due`).
2. **Register** it in `src/libs/server/billing/index.ts` (`asaas: () => new AsaasBillingProvider()`).
3. **Webhook route**: `src/app/(backend)/api/v1/payments/webhooks/asaas/route.ts`
   calling `handleBillingWebhook("asaas", req)`.
4. Set `BILLING_PROVIDER=asaas` and the Asaas env vars.

The shared pipeline (`handleBillingWebhook`) already handles signature check →
idempotency → re-fetch → org lookup via `billing_customers` → upsert.
