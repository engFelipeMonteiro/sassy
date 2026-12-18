import Stripe from "stripe";

import { StripeGateway } from "@/libs/server/billing/stripe";
import { CatalogPrice } from "@/libs/server/billing/types";
import { HttpError } from "@/libs/server/http";

const SAMPLE_PRICE: CatalogPrice = {
  id: "20000000-0000-0000-0000-000000000002",
  planId: "starter",
  planName: "Starter",
  provider: "stripe",
  interval: "month",
  currency: "usd",
  amountMinor: 2900,
  externalPriceId: "price_stripe_123",
};

function makeMockStripe() {
  return {
    customers: {
      create: jest.fn(),
    },
    checkout: {
      sessions: {
        retrieve: jest.fn(),
        expire: jest.fn(),
        create: jest.fn(),
      },
    },
    subscriptions: {
      retrieve: jest.fn(),
      update: jest.fn(),
      cancel: jest.fn(),
    },
    billingPortal: {
      sessions: {
        create: jest.fn(),
      },
    },
    webhooks: {
      constructEvent: jest.fn(),
    },
  };
}

describe("StripeGateway (Phase 3)", () => {
  it("hashes customer parameters into the Stripe idempotencyKey", async () => {
    const mock = makeMockStripe();
    mock.customers.create.mockResolvedValue({ id: "cus_123" });

    const gateway = new StripeGateway({
      client: mock as unknown as Stripe,
      webhookSecret: "whsec_test",
    });

    const id1 = await gateway.ensureCustomer({ orgId: "org-1", name: "Acme", email: "a@acme.com" });
    const id2 = await gateway.ensureCustomer({ orgId: "org-1", name: "Acme Updated", email: "a@acme.com" });

    expect(id1).toBe("cus_123");
    expect(id2).toBe("cus_123");

    const key1 = mock.customers.create.mock.calls[0][1].idempotencyKey;
    const key2 = mock.customers.create.mock.calls[1][1].idempotencyKey;
    expect(key1).toMatch(/^org-cust-org-1-[0-9a-f]{8}$/);
    expect(key2).toMatch(/^org-cust-org-1-[0-9a-f]{8}$/);
    expect(key1).not.toBe(key2);
  });

  it("expires a previously open Stripe checkout session and sets a 30-min expires_at", async () => {
    const mock = makeMockStripe();
    mock.checkout.sessions.retrieve.mockResolvedValue({ id: "cs_prev_open", status: "open" });
    mock.checkout.sessions.expire.mockResolvedValue({ id: "cs_prev_open", status: "expired" });
    mock.checkout.sessions.create.mockResolvedValue({
      id: "cs_new_123",
      url: "https://checkout.stripe.com/pay/cs_new_123",
    });

    const gateway = new StripeGateway({
      client: mock as unknown as Stripe,
      webhookSecret: "whsec_test",
    });

    const beforeSec = Math.floor(Date.now() / 1000);
    const result = await gateway.startSubscription({
      orgId: "org-1",
      customerId: "cus_123",
      price: SAMPLE_PRICE,
      successUrl: "https://app.test/payments?status=success",
      cancelUrl: "https://app.test/payments?status=cancel",
      previousExternalRef: "cs_prev_open",
    });
    const afterSec = Math.floor(Date.now() / 1000);

    expect(mock.checkout.sessions.expire).toHaveBeenCalledWith("cs_prev_open");
    const createPayload = mock.checkout.sessions.create.mock.calls[0][0];
    expect(createPayload.expires_at).toBeGreaterThanOrEqual(beforeSec + 1800);
    expect(createPayload.expires_at).toBeLessThanOrEqual(afterSec + 1800);
    expect(result).toEqual({
      kind: "redirect",
      url: "https://checkout.stripe.com/pay/cs_new_123",
      externalRef: "cs_new_123",
    });
  });

  it("aborts with 409 if the previous Stripe checkout session is already complete", async () => {
    const mock = makeMockStripe();
    mock.checkout.sessions.retrieve.mockResolvedValue({ id: "cs_done", status: "complete" });

    const gateway = new StripeGateway({
      client: mock as unknown as Stripe,
      webhookSecret: "whsec_test",
    });

    await expect(
      gateway.startSubscription({
        orgId: "org-1",
        customerId: "cus_123",
        price: SAMPLE_PRICE,
        successUrl: "https://app.test/payments?status=success",
        cancelUrl: "https://app.test/payments?status=cancel",
        previousExternalRef: "cs_done",
      })
    ).rejects.toMatchObject({ status: 409 });

    expect(mock.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it("reverses cancel_at_period_end in resumeSubscription", async () => {
    const mock = makeMockStripe();
    mock.subscriptions.update.mockResolvedValue({ id: "sub_1", cancel_at_period_end: false });

    const gateway = new StripeGateway({
      client: mock as unknown as Stripe,
      webhookSecret: "whsec_test",
    });

    await gateway.resumeSubscription("sub_1");
    expect(mock.subscriptions.update).toHaveBeenCalledWith("sub_1", { cancel_at_period_end: false });
  });

  it("throws 401 HttpError when Stripe webhook signature fails verification", async () => {
    const mock = makeMockStripe();
    mock.webhooks.constructEvent.mockImplementation(() => {
      throw new Error("bad sig");
    });

    const gateway = new StripeGateway({
      client: mock as unknown as Stripe,
      webhookSecret: "whsec_test",
    });

    await expect(
      gateway.verifyWebhook("{}", new Headers({ "stripe-signature": "t=1,v1=bad" }))
    ).rejects.toBeInstanceOf(HttpError);
  });

  it("returns null on Stripe 404 and rethrows transient 500 errors in fetchSubscription", async () => {
    const mock = makeMockStripe();
    const notFoundErr = Object.assign(new Error("No such subscription"), {
      statusCode: 404,
      code: "resource_missing",
    });
    mock.subscriptions.retrieve.mockRejectedValueOnce(notFoundErr);

    const gateway = new StripeGateway({
      client: mock as unknown as Stripe,
      webhookSecret: "whsec_test",
    });

    expect(await gateway.fetchSubscription("sub_missing")).toBeNull();

    const serverErr = Object.assign(new Error("Stripe unavailable"), { statusCode: 500 });
    mock.subscriptions.retrieve.mockRejectedValueOnce(serverErr);

    await expect(gateway.fetchSubscription("sub_flaky")).rejects.toThrow("Stripe unavailable");
  });
});
