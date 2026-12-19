import crypto from "node:crypto";

import Stripe from "stripe";

import {
  AsaasGateway,
  computeAsaasPaymentPeriod,
  formatDateSaoPaulo,
} from "@/libs/server/billing/asaas";
import { StripeGateway } from "@/libs/server/billing/stripe";
import { CatalogPrice, PaymentGateway } from "@/libs/server/billing/types";
import BillingRepository from "@/services/billing";

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const STARTER_PRICE: CatalogPrice = {
  id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
  planId: "starter",
  planName: "Starter",
  provider: "asaas",
  interval: "month",
  currency: "brl",
  amountMinor: 2900,
  externalPriceId: null,
};
const PRO_PRICE: CatalogPrice = {
  id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2",
  planId: "pro",
  planName: "Pro",
  provider: "asaas",
  interval: "month",
  currency: "brl",
  amountMinor: 19900,
  externalPriceId: null,
};
const MICRO_UPGRADE_PRICE: CatalogPrice = {
  id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3",
  planId: "creator",
  planName: "Creator",
  provider: "asaas",
  interval: "month",
  currency: "brl",
  amountMinor: 3100, // + R$ 2,00 (< R$ 5,00)
  externalPriceId: null,
};

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function makeRepoMock(overrides: Partial<Record<keyof BillingRepository, jest.Mock>> = {}) {
  return {
    findSubscriptionByExternalId: jest.fn().mockResolvedValue(null),
    getCatalogPriceById: jest.fn().mockImplementation(async (id: string) => {
      if (id === STARTER_PRICE.id) return STARTER_PRICE;
      if (id === PRO_PRICE.id) return PRO_PRICE;
      if (id === MICRO_UPGRADE_PRICE.id) return MICRO_UPGRADE_PRICE;
      return null;
    }),
    updateSubscriptionFields: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  } as unknown as BillingRepository & Record<keyof BillingRepository, jest.Mock>;
}

describe("AUD-TST-02 — Shared PaymentGateway Contract Suite", () => {
  describe.each(["stripe", "asaas"] as const)("provider=%s", (providerId) => {
    it("exposes valid GatewayCapabilities and rejects invalid webhooks with 401", async () => {
      let gateway: PaymentGateway;
      if (providerId === "stripe") {
        const mockStripe = {
          webhooks: {
            constructEvent: jest.fn().mockImplementation(() => {
              throw new Error("bad sig");
            }),
          },
        } as unknown as Stripe;
        gateway = new StripeGateway({ client: mockStripe, webhookSecret: "whsec_x" });
      } else {
        gateway = new AsaasGateway({
          apiKey: "$aact_test",
          webhookToken: "tok_secret_1234",
          fetchFn: jest.fn(),
          repo: makeRepoMock(),
        });
      }

      expect(gateway.id).toBe(providerId);
      expect(gateway.capabilities.supportedMethods.length).toBeGreaterThan(0);

      await expect(
        gateway.verifyWebhook(
          JSON.stringify({ id: "evt_1", event: "PAYMENT_CONFIRMED" }),
          new Headers({
            "stripe-signature": "bad",
            "asaas-access-token": "wrong",
          })
        )
      ).rejects.toMatchObject({ status: 401 });
    });

    it("creates customer idempotently with required credentials/headers", async () => {
      if (providerId === "stripe") {
        const create = jest.fn().mockResolvedValue({ id: "cus_stripe_1" });
        const gateway = new StripeGateway({
          client: { customers: { create } } as unknown as Stripe,
          webhookSecret: "whsec_x",
        });

        const id = await gateway.ensureCustomer({
          orgId: ORG_ID,
          name: "Acme",
          email: "a@acme.com",
        });
        expect(id).toBe("cus_stripe_1");
        expect(create.mock.calls[0][1].idempotencyKey).toMatch(
          new RegExp(`^org-cust-${ORG_ID}-[0-9a-f]{8}$`)
        );
      } else {
        const fetchMock = jest
          .fn()
          .mockResolvedValueOnce(jsonResponse({ data: [{ id: "cus_asaas_1", cpfCnpj: "52998224725" }] }));

        const gateway = new AsaasGateway({
          apiKey: "$aact_test",
          webhookToken: "tok_secret",
          environment: "sandbox",
          fetchFn: fetchMock,
          repo: makeRepoMock(),
        });

        await expect(
          gateway.ensureCustomer({ orgId: ORG_ID, name: "Acme", taxId: null })
        ).rejects.toMatchObject({ status: 422, publicMessage: "TAX_ID_REQUIRED" });

        const id = await gateway.ensureCustomer({
          orgId: ORG_ID,
          name: "Acme",
          email: "a@acme.com",
          taxId: "529.982.247-25",
        });
        expect(id).toBe("cus_asaas_1");
        expect(fetchMock.mock.calls[0][0]).toContain("https://api-sandbox.asaas.com/v3/customers");
        const headers = fetchMock.mock.calls[0][1]?.headers as Record<string, string>;
        expect(headers.access_token).toBe("$aact_test");
        expect(headers["User-Agent"]).toBeTruthy();
      }
    });
  });

  describe("AsaasGateway v3 semantics, Decision Table 1..7, Trial 2B & Upgrade 1A", () => {
    const FIXED_NOW = Date.parse("2026-06-15T15:00:00.000Z"); // 2026-06-15 12:00 BRT

    it("omits callback on localhost, preserves active trial nextDueDate (2B), and aborts 409 if previous incomplete was already paid", async () => {
      const fetchMock = jest
        .fn()
        // Case A: check previous incomplete sub that ALREADY received payment -> 409!
        .mockResolvedValueOnce(
          jsonResponse({ id: "sub_old_inc", customer: "cus_1", status: "ACTIVE", cycle: "MONTHLY" })
        )
        .mockResolvedValueOnce(
          jsonResponse({
            data: [
              {
                id: "pay_1",
                customer: "cus_1",
                dueDate: "2026-06-15",
                status: "CONFIRMED",
                invoiceUrl: "https://sandbox.asaas.com/i/1",
              },
            ],
          })
        )
        // Case B: fresh subscription during active trial -> DELETE skipped (none), POST + GET payments
        .mockResolvedValueOnce(
          jsonResponse({
            id: "sub_new_1",
            customer: "cus_1",
            status: "ACTIVE",
            nextDueDate: "2026-06-20",
            cycle: "MONTHLY",
          })
        )
        .mockResolvedValueOnce(
          jsonResponse({
            data: [
              {
                id: "pay_new_1",
                customer: "cus_1",
                dueDate: "2026-06-20",
                status: "PENDING",
                invoiceUrl: "https://sandbox.asaas.com/i/new1",
              },
            ],
          })
        );

      const gateway = new AsaasGateway({
        apiKey: "$aact_test",
        webhookToken: "tok",
        fetchFn: fetchMock,
        repo: makeRepoMock(),
        now: () => FIXED_NOW,
      });

      // Case A: previous incomplete was paid in another tab -> must abort 409 without DELETE!
      await expect(
        gateway.startSubscription({
          orgId: ORG_ID,
          customerId: "cus_1",
          price: STARTER_PRICE,
          successUrl: "https://app.example.com/payments",
          cancelUrl: "https://app.example.com/cancel",
          previousExternalRef: "sub_old_inc",
        })
      ).rejects.toMatchObject({ status: 409 });

      // Case B: localhost omits callback + trial ends 2026-06-20 -> nextDueDate = 2026-06-20
      const started = await gateway.startSubscription({
        orgId: ORG_ID,
        customerId: "cus_1",
        price: STARTER_PRICE,
        paymentMethod: "pix",
        successUrl: "http://localhost:3000/payments",
        cancelUrl: "http://localhost:3000/cancel",
        trialEndsAt: "2026-06-20T18:00:00.000Z",
      });

      expect(started).toEqual({
        kind: "pending_invoice",
        externalSubscriptionId: "sub_new_1",
        invoiceUrl: "https://sandbox.asaas.com/i/new1",
      });

      const postBody = JSON.parse(fetchMock.mock.calls[2][1]?.body as string);
      expect(postBody.nextDueDate).toBe("2026-06-20");
      expect(postBody.billingType).toBe("PIX");
      expect(postBody.value).toBe(29);
      expect(postBody.callback).toBeUndefined();
      expect(postBody.externalReference).toBe(`${ORG_ID}:${STARTER_PRICE.id}`);
    });

    it("evaluates 7-row decision table strictly in order (first match wins), ignores pre-generated future PENDING, and auto-reactivates dunning", async () => {
      const repo = makeRepoMock({
        findSubscriptionByExternalId: jest.fn().mockImplementation(async (_p, id) => {
          if (id === "sub_dunning_paid") {
            return {
              org_id: ORG_ID,
              provider: "asaas",
              external_subscription_id: id,
              plan: "starter",
              plan_price_id: STARTER_PRICE.id,
              inactivation_reason: "dunning",
            };
          }
          if (id === "sub_user_cancel_paid") {
            return {
              org_id: ORG_ID,
              provider: "asaas",
              external_subscription_id: id,
              plan: "starter",
              plan_price_id: STARTER_PRICE.id,
              inactivation_reason: "user_cancel",
            };
          }
          return null;
        }),
      });

      const fetchMock = jest
        .fn()
        // 1) Deleted with paid current cycle (Row 1 -> active + cancelAtPeriodEnd: true)
        .mockResolvedValueOnce(
          jsonResponse({ id: "sub_del_paid", customer: "cus_1", deleted: true, status: "ACTIVE", cycle: "MONTHLY" })
        )
        .mockResolvedValueOnce(
          jsonResponse({
            data: [{ id: "p1", dueDate: "2026-06-01", status: "RECEIVED", customer: "cus_1" }],
          })
        )
        // 2) INACTIVE + OVERDUE (Row 4a -> paused with oldestOverdue.invoiceUrl)
        .mockResolvedValueOnce(
          jsonResponse({ id: "sub_inact_ov", customer: "cus_1", status: "INACTIVE", cycle: "MONTHLY" })
        )
        .mockResolvedValueOnce(
          jsonResponse({
            data: [
              { id: "p2", dueDate: "2026-06-10", status: "OVERDUE", invoiceUrl: "https://asaas/ov2", customer: "cus_1" },
              { id: "p1", dueDate: "2026-05-10", status: "OVERDUE", invoiceUrl: "https://asaas/ov1", customer: "cus_1" },
            ],
          })
        )
        // 3) INACTIVE without OVERDUE + inactivation_reason='dunning' (Row 4b -> PUT ACTIVE + return active)
        .mockResolvedValueOnce(
          jsonResponse({ id: "sub_dunning_paid", customer: "cus_1", status: "INACTIVE", cycle: "MONTHLY" })
        )
        .mockResolvedValueOnce(
          jsonResponse({
            data: [{ id: "p1", dueDate: "2026-06-05", status: "RECEIVED", customer: "cus_1" }],
          })
        )
        .mockResolvedValueOnce(jsonResponse({ id: "sub_dunning_paid", status: "ACTIVE" }))
        // 4) INACTIVE without OVERDUE + inactivation_reason='user_cancel' ->Row 4c active + cancelAtPeriodEnd: true
        .mockResolvedValueOnce(
          jsonResponse({ id: "sub_user_cancel_paid", customer: "cus_1", status: "INACTIVE", cycle: "MONTHLY" })
        )
        .mockResolvedValueOnce(
          jsonResponse({
            data: [{ id: "p1", dueDate: "2026-06-05", status: "RECEIVED", customer: "cus_1" }],
          })
        )
        // 5) ACTIVE + paid current cycle + pre-generated PENDING 40 days ahead -> Row 6 active (NOT incomplete!)
        .mockResolvedValueOnce(
          jsonResponse({ id: "sub_future_pending", customer: "cus_1", status: "ACTIVE", cycle: "MONTHLY" })
        )
        .mockResolvedValueOnce(
          jsonResponse({
            data: [
              { id: "p_next", dueDate: "2026-07-14", status: "PENDING", invoiceUrl: "https://asaas/next", customer: "cus_1" },
              { id: "p_cur", dueDate: "2026-06-14", status: "CONFIRMED", customer: "cus_1" },
            ],
          })
        )
        // 6) ACTIVE + OVERDUE (Row 5 -> past_due even when subscription.status is ACTIVE)
        .mockResolvedValueOnce(
          jsonResponse({ id: "sub_overdue_active", customer: "cus_1", status: "ACTIVE", cycle: "MONTHLY" })
        )
        .mockResolvedValueOnce(
          jsonResponse({
            data: [{ id: "p_ov", dueDate: "2026-06-01", status: "OVERDUE", invoiceUrl: "https://asaas/pay", customer: "cus_1" }],
          })
        );

      const gateway = new AsaasGateway({
        apiKey: "$aact_test",
        webhookToken: "tok",
        fetchFn: fetchMock,
        repo,
        now: () => FIXED_NOW,
      });

      const r1 = await gateway.fetchSubscription("sub_del_paid");
      expect(r1).toMatchObject({ status: "active", cancelAtPeriodEnd: true, pendingInvoiceUrl: null });

      const r4a = await gateway.fetchSubscription("sub_inact_ov");
      expect(r4a).toMatchObject({ status: "paused", pendingInvoiceUrl: "https://asaas/ov1" });

      const r4b = await gateway.fetchSubscription("sub_dunning_paid");
      expect(r4b).toMatchObject({ status: "active", cancelAtPeriodEnd: false, inactivationReason: null });
      expect(fetchMock.mock.calls[6][0]).toContain("/subscriptions/sub_dunning_paid");
      expect(fetchMock.mock.calls[6][1]?.method).toBe("PUT");

      const r4c = await gateway.fetchSubscription("sub_user_cancel_paid");
      expect(r4c).toMatchObject({ status: "active", cancelAtPeriodEnd: true });

      const r6 = await gateway.fetchSubscription("sub_future_pending");
      expect(r6).toMatchObject({ status: "active", cancelAtPeriodEnd: false, pendingInvoiceUrl: "https://asaas/next" });

      const r5 = await gateway.fetchSubscription("sub_overdue_active");
      expect(r5).toMatchObject({ status: "past_due", pendingInvoiceUrl: "https://asaas/pay" });
    });

    it("computes server-side overdue debt on cancelSubscription (DELETE vs INACTIVE + user_cancel)", async () => {
      const repo = makeRepoMock();
      const fetchMock = jest
        .fn()
        // 1) No overdue -> DELETE
        .mockResolvedValueOnce(jsonResponse({ data: [{ id: "p1", dueDate: "2026-07-01", status: "PENDING" }] }))
        .mockResolvedValueOnce(jsonResponse({ deleted: true }))
        // 2) Has overdue -> update inactivation_reason='user_cancel' + PUT INACTIVE
        .mockResolvedValueOnce(jsonResponse({ data: [{ id: "p2", dueDate: "2026-06-01", status: "OVERDUE" }] }))
        .mockResolvedValueOnce(jsonResponse({ id: "sub_ov", status: "INACTIVE" }));

      const gateway = new AsaasGateway({
        apiKey: "$aact_test",
        webhookToken: "tok",
        fetchFn: fetchMock,
        repo,
        now: () => FIXED_NOW,
      });

      await gateway.cancelSubscription("sub_clean");
      expect(fetchMock.mock.calls[1][1]?.method).toBe("DELETE");

      await gateway.cancelSubscription("sub_ov");
      expect(repo.updateSubscriptionFields).toHaveBeenCalledWith("asaas", "sub_ov", {
        inactivation_reason: "user_cancel",
      });
      expect(fetchMock.mock.calls[3][1]?.method).toBe("PUT");
      expect(JSON.parse(fetchMock.mock.calls[3][1]?.body as string)).toEqual({ status: "INACTIVE" });
    });

    it("implements Decision 1A changePlan: prorated charge (>= R$5), micro-diff waiver (< R$5), downgrade scheduling & webhook finalization", async () => {
      const startIso = "2026-06-01T03:00:00.000Z";
      const endIso = "2026-07-02T02:59:59.999Z";

      const repo = makeRepoMock({
        findSubscriptionByExternalId: jest.fn().mockImplementation(async (_p, id) => {
          if (id === "sub_pro_to_starter") {
            return {
              org_id: ORG_ID,
              provider: "asaas",
              external_subscription_id: id,
              plan: "pro",
              plan_price_id: PRO_PRICE.id,
              status: "active",
              current_period_start: startIso,
              current_period_end: endIso,
            };
          }
          return {
            org_id: ORG_ID,
            provider: "asaas",
            external_subscription_id: id,
            plan: "starter",
            plan_price_id: STARTER_PRICE.id,
            status: "active",
            current_period_start: startIso,
            current_period_end: endIso,
          };
        }),
      });

      const fetchMock = jest
        .fn()
        // A) Prorated upgrade Starter -> Pro (~50% of R$ 170 => ~R$ 90 >= R$ 5): GET sub, GET payments, POST /payments
        .mockResolvedValueOnce(jsonResponse({ id: "sub_upg", customer: "cus_1", status: "ACTIVE", cycle: "MONTHLY" }))
        .mockResolvedValueOnce(jsonResponse({ data: [{ id: "p_next", dueDate: "2026-07-01", status: "PENDING" }] }))
        .mockResolvedValueOnce(jsonResponse({ id: "pay_prorata_1", invoiceUrl: "https://asaas/upg1" }))
        // B) Micro-diff waiver (< R$ 5): GET sub, GET payments, PUT /subscriptions
        .mockResolvedValueOnce(jsonResponse({ id: "sub_micro", customer: "cus_1", status: "ACTIVE", cycle: "MONTHLY" }))
        .mockResolvedValueOnce(jsonResponse({ data: [{ id: "p_next", dueDate: "2026-07-01", status: "PENDING" }] }))
        .mockResolvedValueOnce(jsonResponse({ id: "sub_micro", value: 31 }))
        // C) Downgrade Pro -> Starter: GET sub, GET payments, PUT /subscriptions (keeps local plan = pro + sets scheduled_plan_price_id)
        .mockResolvedValueOnce(jsonResponse({ id: "sub_pro_to_starter", customer: "cus_1", status: "ACTIVE", cycle: "MONTHLY" }))
        .mockResolvedValueOnce(jsonResponse({ data: [{ id: "p_next", dueDate: "2026-07-01", status: "PENDING" }] }))
        .mockResolvedValueOnce(jsonResponse({ id: "sub_pro_to_starter", value: 29 }))
        // D) finalizePaidUpgrade after webhook PAYMENT_CONFIRMED: GET /payments/pay_prorata_1, PUT /subscriptions
        .mockResolvedValueOnce(
          jsonResponse({
            id: "pay_prorata_1",
            status: "CONFIRMED",
            externalReference: `upgrade:${ORG_ID}:sub_upg:${PRO_PRICE.id}`,
          })
        )
        .mockResolvedValueOnce(jsonResponse({ id: "sub_upg", value: 199 }));

      const gateway = new AsaasGateway({
        apiKey: "$aact_test",
        webhookToken: "tok",
        fetchFn: fetchMock,
        repo,
        now: () => FIXED_NOW,
      });

      const resA = await gateway.changePlan("sub_upg", PRO_PRICE, ORG_ID);
      expect(resA).toEqual({
        status: "pending_upgrade_payment",
        invoiceUrl: "https://asaas/upg1",
      });
      const postPaymentBody = JSON.parse(fetchMock.mock.calls[2][1]?.body as string);
      expect(postPaymentBody.externalReference).toBe(`upgrade:${ORG_ID}:sub_upg:${PRO_PRICE.id}`);
      expect(postPaymentBody.value).toBeGreaterThanOrEqual(5);

      const resB = await gateway.changePlan("sub_micro", MICRO_UPGRADE_PRICE, ORG_ID);
      expect(resB).toEqual({ status: "applied", invoiceUrl: null });
      const microPutBody = JSON.parse(fetchMock.mock.calls[5][1]?.body as string);
      expect(microPutBody.externalReference).toBe(`${ORG_ID}:${MICRO_UPGRADE_PRICE.id}`);

      const resC = await gateway.changePlan("sub_pro_to_starter", STARTER_PRICE, ORG_ID);
      expect(resC).toEqual({ status: "scheduled", invoiceUrl: null });
      const downPutBody = JSON.parse(fetchMock.mock.calls[8][1]?.body as string);
      expect(downPutBody.updatePendingPayments).toBe(true);
      expect(downPutBody.externalReference).toBe(`${ORG_ID}:${STARTER_PRICE.id}`);
      expect(repo.updateSubscriptionFields).toHaveBeenCalledWith("asaas", "sub_pro_to_starter", {
        scheduled_plan_price_id: STARTER_PRICE.id,
        pending_upgrade_payment_id: null,
        pending_upgrade_price_id: null,
      });

      const finalized = await gateway.finalizePaidUpgrade({
        paymentId: "pay_prorata_1",
        orgId: ORG_ID,
        externalSubscriptionId: "sub_upg",
        newPrice: PRO_PRICE,
      });
      expect(finalized).toBe(true);
    });

    it("rejects Asaas webhook when account.id differs from ASAAS_ACCOUNT_ID and retries GET on HTTP 429", async () => {
      const fetchMock = jest
        .fn()
        .mockResolvedValueOnce(jsonResponse({ message: "rate limited" }, 429))
        .mockResolvedValueOnce(jsonResponse({ data: [{ id: "wh_1", enabled: true, interrupted: false }] }));

      const gateway = new AsaasGateway({
        apiKey: "$aact_test",
        webhookToken: crypto.randomBytes(16).toString("hex"),
        accountId: "acc_prod_123",
        fetchFn: fetchMock,
        repo: makeRepoMock(),
        retryBaseDelayMs: 1,
      });

      const webhooks = await gateway.listWebhooks();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(webhooks).toHaveLength(1);

      const gatewayToken = (gateway as unknown as { webhookToken: string }).webhookToken;
      await expect(
        gateway.verifyWebhook(
          JSON.stringify({
            id: "evt_sandbox_leak",
            event: "PAYMENT_CONFIRMED",
            account: { id: "acc_sandbox_999" },
          }),
          new Headers({ "asaas-access-token": gatewayToken })
        )
      ).rejects.toMatchObject({ status: 401 });
    });

    it("computes Sao Paulo period boundaries cleanly without UTC day-shift bugs", () => {
      expect(formatDateSaoPaulo(new Date("2026-06-15T01:30:00.000Z"))).toBe("2026-06-14");
      const period = computeAsaasPaymentPeriod("2026-01-31", "MONTHLY");
      expect(period).toEqual({
        start: "2026-01-31T03:00:00.000Z",
        end: "2026-03-01T02:59:59.999Z",
      });
    });
  });
});
