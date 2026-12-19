jest.mock("@/libs/supabase/admin", () => ({
  supabaseAdminClient: {},
}));

import type { SupabaseClient } from "@supabase/supabase-js";

import { buildFinishCheckoutEmail } from "@/constants/finish-checkout-email";
import { NormalizedEvent, NormalizedSubscription, PaymentGateway } from "@/libs/server/billing/types";
import {
  extractOrgIdFromExternalReference,
  handleBillingWebhook,
  MAX_WEBHOOK_ATTEMPTS,
  retryFailedBillingEvents,
} from "@/libs/server/billing/webhook";
import BillingRepository from "@/services/billing";

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ORG_ID = "22222222-2222-4222-8222-222222222222";
const PRICE_UUID = "33333333-3333-4333-8333-333333333333";

function makeGateway(overrides: Partial<PaymentGateway> = {}): PaymentGateway {
  return {
    id: "stripe",
    capabilities: {
      hostedCheckout: true,
      hostedPortal: true,
      inAppCancel: false,
      inAppPlanChange: false,
      invoiceLink: false,
      requiresTaxId: false,
      supportedMethods: ["card"],
    },
    ensureCustomer: jest.fn(),
    startSubscription: jest.fn(),
    cancelSubscription: jest.fn(),
    changePlan: jest.fn(),
    verifyWebhook: jest.fn(),
    fetchSubscription: jest.fn(),
    ...overrides,
  };
}

function makeSupabaseMock() {
  const upsert = jest.fn().mockResolvedValue({ error: null });
  const from = jest.fn().mockReturnValue({ upsert });
  return { from, upsert } as unknown as SupabaseClient & { upsert: jest.Mock };
}

function makeRepoMock(overrides: Partial<Record<keyof BillingRepository, jest.Mock>> = {}) {
  return {
    claimBillingEvent: jest.fn().mockResolvedValue(1),
    completeBillingEvent: jest.fn().mockResolvedValue(undefined),
    failBillingEvent: jest.fn().mockResolvedValue(undefined),
    claimRetryableBillingEvents: jest.fn().mockResolvedValue([]),
    findCatalogPriceByExternalId: jest.fn().mockResolvedValue({
      id: PRICE_UUID,
      planId: "pro",
      planName: "Pro",
      provider: "stripe",
      interval: "month",
      currency: "usd",
      amountMinor: 9900,
      externalPriceId: "price_pro",
    }),
    findSubscriptionByExternalId: jest.fn().mockResolvedValue(null),
    getCatalogPriceById: jest.fn().mockResolvedValue(null),
    planExists: jest.fn().mockResolvedValue(true),
    findOrgByCustomer: jest.fn().mockResolvedValue(ORG_ID),
    applySubscriptionSnapshot: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  } as unknown as BillingRepository & Record<keyof BillingRepository, jest.Mock>;
}

const BASE_EVENT: NormalizedEvent = {
  externalEventId: "evt_1",
  type: "checkout.session.completed",
  subscriptionId: "sub_1",
  customerId: "cus_1",
  externalReference: ORG_ID,
  isActivation: true,
  rawPayload: { id: "evt_1" },
};

const BASE_SUB: NormalizedSubscription = {
  externalId: "sub_1",
  externalCustomerId: "cus_1",
  externalPriceId: "price_pro",
  planId: "pro",
  planPriceId: PRICE_UUID,
  status: "active",
  currentPeriodStart: "2026-12-01T00:00:00.000Z",
  currentPeriodEnd: "2026-12-31T23:59:59.000Z",
  cancelAtPeriodEnd: false,
  pendingInvoiceUrl: null,
};

describe("Webhook pipeline, retry worker & email builder (Phase 3)", () => {
  it("returns 401 when webhook verification fails", async () => {
    const gateway = makeGateway({
      verifyWebhook: jest.fn().mockRejectedValue(new Error("Invalid signature")),
    });
    const repo = makeRepoMock();
    const res = await handleBillingWebhook(
      "stripe",
      new Request("https://app.test/api/v1/payments/webhooks/stripe", { method: "POST", body: "{}" }),
      { gateway, repo: repo as unknown as BillingRepository, supabase: makeSupabaseMock(), skipInlineOutboxDispatch: true }
    );

    expect(res.status).toBe(401);
    expect(repo.claimBillingEvent).not.toHaveBeenCalled();
  });

  it("returns 500 only when persisting the claim in DB fails", async () => {
    const gateway = makeGateway({
      verifyWebhook: jest.fn().mockResolvedValue(BASE_EVENT),
    });
    const repo = makeRepoMock({
      claimBillingEvent: jest.fn().mockRejectedValue(new Error("DB down")),
    });

    const res = await handleBillingWebhook(
      "stripe",
      new Request("https://app.test/api/v1/payments/webhooks/stripe", { method: "POST", body: "{}" }),
      { gateway, repo: repo as unknown as BillingRepository, supabase: makeSupabaseMock(), skipInlineOutboxDispatch: true }
    );

    expect(res.status).toBe(500);
  });

  it("returns HTTP 200 and records status=failed (never silently drops) when org or plan is unresolved", async () => {
    const gateway = makeGateway({
      verifyWebhook: jest.fn().mockResolvedValue(BASE_EVENT),
      fetchSubscription: jest.fn().mockResolvedValue(BASE_SUB),
    });
    const repo = makeRepoMock({
      findOrgByCustomer: jest.fn().mockResolvedValue(null),
    });

    const res = await handleBillingWebhook(
      "stripe",
      new Request("https://app.test/api/v1/payments/webhooks/stripe", { method: "POST", body: "{}" }),
      { gateway, repo: repo as unknown as BillingRepository, supabase: makeSupabaseMock(), skipInlineOutboxDispatch: true }
    );

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ received: true });
    expect(repo.failBillingEvent).toHaveBeenCalledWith(
      "stripe",
      "evt_1",
      "ORG_NOT_FOUND_FOR_CUSTOMER:cus_1",
      60
    );
    expect(repo.applySubscriptionSnapshot).not.toHaveBeenCalled();
  });

  it("blocks mutation permanently on EXTERNAL_REFERENCE_ORG_MISMATCH and emits security alert", async () => {
    const gateway = makeGateway({
      verifyWebhook: jest.fn().mockResolvedValue({
        ...BASE_EVENT,
        externalReference: `${OTHER_ORG_ID}:${PRICE_UUID}`,
      }),
      fetchSubscription: jest.fn().mockResolvedValue(BASE_SUB),
    });
    const supabase = makeSupabaseMock();
    const repo = makeRepoMock();

    const res = await handleBillingWebhook(
      "stripe",
      new Request("https://app.test/api/v1/payments/webhooks/stripe", { method: "POST", body: "{}" }),
      { gateway, repo: repo as unknown as BillingRepository, supabase, skipInlineOutboxDispatch: true }
    );

    expect(res.status).toBe(200);
    expect(repo.applySubscriptionSnapshot).not.toHaveBeenCalled();
    expect(repo.failBillingEvent).toHaveBeenCalledWith(
      "stripe",
      "evt_1",
      "EXTERNAL_REFERENCE_ORG_MISMATCH",
      null
    );
    expect(supabase.upsert).toHaveBeenCalled();
  });

  it("passes deterministic subscription.activated dedupe_key to applySubscriptionSnapshot", async () => {
    const gateway = makeGateway({
      verifyWebhook: jest.fn().mockResolvedValue(BASE_EVENT),
      fetchSubscription: jest.fn().mockResolvedValue(BASE_SUB),
    });
    const repo = makeRepoMock();

    const res = await handleBillingWebhook(
      "stripe",
      new Request("https://app.test/api/v1/payments/webhooks/stripe", { method: "POST", body: "{}" }),
      { gateway, repo: repo as unknown as BillingRepository, supabase: makeSupabaseMock(), skipInlineOutboxDispatch: true }
    );

    expect(res.status).toBe(200);
    expect(repo.applySubscriptionSnapshot).toHaveBeenCalledWith(
      ORG_ID,
      "stripe",
      expect.objectContaining({ externalId: "sub_1", planId: "pro", planPriceId: PRICE_UUID }),
      [
        expect.objectContaining({
          event_type: "subscription.activated",
          dedupe_key: "subscription.activated:stripe:sub_1",
        }),
      ]
    );
    expect(repo.completeBillingEvent).toHaveBeenCalledWith("stripe", "evt_1");
  });

  it("reprocesses failed events via retryFailedBillingEvents and dead-letters at MAX_WEBHOOK_ATTEMPTS", async () => {
    const gateway = makeGateway({
      fetchSubscription: jest.fn().mockResolvedValueOnce(BASE_SUB).mockResolvedValueOnce(null),
    });
    const repo = makeRepoMock({
      claimRetryableBillingEvents: jest.fn().mockResolvedValue([
        {
          provider: "stripe",
          external_event_id: "evt_retry_ok",
          type: "customer.subscription.updated",
          payload: {
            externalEventId: "evt_retry_ok",
            type: "customer.subscription.updated",
            subscriptionId: "sub_1",
            customerId: "cus_1",
            externalReference: ORG_ID,
            isActivation: false,
            rawPayload: {},
          },
          status: "processing",
          attempts: 2,
          last_error: null,
          locked_at: new Date().toISOString(),
          next_retry_at: null,
        },
        {
          provider: "stripe",
          external_event_id: "evt_dead",
          type: "customer.subscription.updated",
          payload: {
            externalEventId: "evt_dead",
            type: "customer.subscription.updated",
            subscriptionId: "sub_missing",
            customerId: "cus_1",
            externalReference: null,
            isActivation: false,
            rawPayload: {},
          },
          status: "processing",
          attempts: MAX_WEBHOOK_ATTEMPTS,
          last_error: null,
          locked_at: new Date().toISOString(),
          next_retry_at: null,
        },
      ]),
    });

    const summary = await retryFailedBillingEvents(
      { limit: 10 },
      {
        supabase: makeSupabaseMock(),
        repo: repo as unknown as BillingRepository,
        gatewayResolver: () => gateway,
      }
    );

    expect(summary).toEqual({
      claimed: 2,
      processed: 1,
      failed: 0,
      deadLettered: 1,
    });
    expect(repo.failBillingEvent).toHaveBeenCalledWith(
      "stripe",
      "evt_dead",
      "SUBSCRIPTION_NOT_FOUND:sub_missing",
      null
    );
  });

  it("extracts orgId from plain, composite, and upgrade externalReference formats", () => {
    expect(extractOrgIdFromExternalReference(ORG_ID)).toBe(ORG_ID);
    expect(extractOrgIdFromExternalReference(`${ORG_ID}:${PRICE_UUID}`)).toBe(ORG_ID);
    expect(extractOrgIdFromExternalReference(`upgrade:${ORG_ID}:sub_1:${PRICE_UUID}`)).toBe(ORG_ID);
    expect(extractOrgIdFromExternalReference("not-a-uuid")).toBeNull();
  });

  it("builds finish-checkout email with configured NEXT_PUBLIC_PROJECT_URL and HTML escaping", () => {
    const html = buildFinishCheckoutEmail({
      plan: "pro<script>",
      projectUrl: "https://myapp.example.com/",
    });
    expect(html).toContain("https://myapp.example.com/dashboard/subscription");
    expect(html).toContain("pro&lt;script&gt;");
    expect(html).not.toContain("sassy-hazel.vercel.app");
  });
});
