jest.mock("@/libs/supabase/admin", () => ({
  supabaseAdminClient: {},
}));

import type { SupabaseClient } from "@supabase/supabase-js";

import { checkAsaasWebhookHealth } from "@/libs/server/billing/asaasMonitor";
import { runBillingReconciliation } from "@/libs/server/billing/reconcile";
import BillingRepository from "@/services/billing";

describe("Reconciliation Dunning/TTL Order (BIL-REC-01) & Webhook Health Monitor (OPS-MON-01)", () => {
  it("runs reconcile -> dunning inactivation -> incomplete TTL expiration in strict order", async () => {
    const callOrder: string[] = [];
    const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000).toISOString();

    const initialSubs = [
      {
        org_id: "org-1",
        provider: "asaas",
        external_subscription_id: "sub_past_due",
        external_price_id: null,
        plan_price_id: "price-1",
        plan: "starter",
        status: "past_due",
        current_period_start: tenDaysAgo,
        current_period_end: tenDaysAgo,
        cancel_at_period_end: false,
        past_due_since: tenDaysAgo,
        created_at: tenDaysAgo,
        updated_at: tenDaysAgo,
      },
      {
        org_id: "org-2",
        provider: "asaas",
        external_subscription_id: "sub_incomplete_old",
        external_price_id: null,
        plan_price_id: "price-1",
        plan: "starter",
        status: "incomplete",
        current_period_start: null,
        current_period_end: null,
        cancel_at_period_end: false,
        past_due_since: null,
        created_at: tenDaysAgo,
        updated_at: tenDaysAgo,
      },
    ];

    const repo = {
      listNonTerminalSubscriptions: jest.fn().mockResolvedValue(initialSubs),
      getBillingSettings: jest.fn().mockResolvedValue({
        past_due_grace_days: 7,
        incomplete_ttl_days: 7,
      }),
      findCatalogPriceByExternalId: jest.fn().mockResolvedValue(null),
      getCatalogPriceById: jest.fn().mockResolvedValue(null),
      applySubscriptionSnapshot: jest.fn().mockImplementation(async (_org, _prov, snap) => {
        callOrder.push(`snapshot:${snap.externalId}:${snap.status}`);
      }),
      expireStaleCheckoutAttempts: jest.fn().mockImplementation(async () => {
        callOrder.push("expire_attempts");
        return 2;
      }),
    } as unknown as BillingRepository;

    const asaasMockGateway = {
      id: "asaas" as const,
      capabilities: {
        hostedCheckout: false,
        hostedPortal: false,
        inAppCancel: true,
        inAppPlanChange: true,
        invoiceLink: true,
        requiresTaxId: true,
        supportedMethods: ["card", "pix", "boleto"] as const,
      },
      ensureCustomer: jest.fn(),
      startSubscription: jest.fn(),
      cancelSubscription: jest.fn(),
      changePlan: jest.fn(),
      verifyWebhook: jest.fn(),
      fetchSubscription: jest.fn().mockImplementation(async (subId: string) => {
        callOrder.push(`fetch:${subId}`);
        if (subId === "sub_past_due") {
          return {
            externalId: subId,
            externalCustomerId: "cus_1",
            externalPriceId: null,
            planId: "starter",
            planPriceId: "price-1",
            status: callOrder.includes("dunning:sub_past_due") ? "paused" : "past_due",
            currentPeriodStart: tenDaysAgo,
            currentPeriodEnd: tenDaysAgo,
            cancelAtPeriodEnd: false,
            pendingInvoiceUrl: "https://asaas/ov",
          };
        }
        return {
          externalId: subId,
          externalCustomerId: "cus_2",
          externalPriceId: null,
          planId: "starter",
          planPriceId: "price-1",
          status: "incomplete",
          currentPeriodStart: null,
          currentPeriodEnd: null,
          cancelAtPeriodEnd: false,
          pendingInvoiceUrl: "https://asaas/inc",
        };
      }),
      inactivateForDunning: jest.fn().mockImplementation(async (subId: string) => {
        callOrder.push(`dunning:${subId}`);
      }),
      deleteIncompleteSubscription: jest.fn().mockImplementation(async (subId: string) => {
        callOrder.push(`delete_inc:${subId}`);
      }),
    };

    const result = await runBillingReconciliation({
      supabase: {} as SupabaseClient,
      repo,
      gatewayResolver: () => asaasMockGateway,
    });

    expect(result.updated).toBe(2);
    expect(result.dunningInactivated).toBe(1);
    expect(result.incompleteExpired).toBe(1);
    expect(result.expiredAttempts).toBe(2);

    // Step 1 reconcile ran BEFORE dunning & expire_attempts; delete_inc ran last
    const dunningIdx = callOrder.indexOf("dunning:sub_past_due");
    const expireIdx = callOrder.indexOf("expire_attempts");
    const deleteIdx = callOrder.indexOf("delete_inc:sub_incomplete_old");
    expect(dunningIdx).toBeGreaterThan(2);
    expect(expireIdx).toBeGreaterThan(dunningIdx);
    expect(deleteIdx).toBeGreaterThan(expireIdx);
  });

  it("alerts via domain_outbox when Asaas webhook queue is interrupted or disabled", async () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const upsert = jest.fn().mockResolvedValue({ error: null });
    const supabase = { from: jest.fn().mockReturnValue({ upsert }) } as unknown as SupabaseClient;

    const health = await checkAsaasWebhookHealth({
      isConfigured: true,
      supabase,
      listWebhooks: async () => [
        { id: "wh_1", url: "https://app.test/api/v1/payments/webhooks/asaas", enabled: true, interrupted: true },
      ],
    });

    expect(health).toMatchObject({
      checked: true,
      webhookCount: 1,
      interruptedCount: 1,
      disabledCount: 0,
    });
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({ event_type: "billing.webhook_interrupted" }),
      { onConflict: "dedupe_key", ignoreDuplicates: true }
    );
    errorSpy.mockRestore();
  });
});
