import {
  CatalogStripeRow,
  StripePriceSnapshot,
  verifyStripeCatalogRows,
} from "@/libs/server/billing/catalogVerify";
import { requireCronSecret } from "@/libs/server/cronAuth";
import { HttpError } from "@/libs/server/http";

describe("requireCronSecret", () => {
  const SECRET = "super-secret-cron-token-1234";

  it("accepts matching Bearer secret", () => {
    const req = new Request("https://app.test/api/v1/cron/process-billing", {
      headers: { authorization: `Bearer ${SECRET}` },
    });
    expect(() => requireCronSecret(req, SECRET)).not.toThrow();
  });

  it("rejects missing or invalid secret with 401 and missing configuration with 503", () => {
    const missingAuth = new Request("https://app.test/api/v1/cron/process-billing");
    expect(() => requireCronSecret(missingAuth, SECRET)).toThrow(HttpError);
    try {
      requireCronSecret(missingAuth, SECRET);
    } catch (e) {
      expect((e as HttpError).status).toBe(401);
    }

    const wrongAuth = new Request("https://app.test/api/v1/cron/process-billing", {
      headers: { authorization: "Bearer wrong-secret-value-0000" },
    });
    try {
      requireCronSecret(wrongAuth, SECRET);
    } catch (e) {
      expect((e as HttpError).status).toBe(401);
    }

    try {
      requireCronSecret(missingAuth, undefined);
    } catch (e) {
      expect((e as HttpError).status).toBe(503);
    }
  });
});

describe("verifyStripeCatalogRows (BIL-CAT-01.5)", () => {
  const baseRow: CatalogStripeRow = {
    id: "uuid-1",
    plan_id: "starter",
    interval: "month",
    currency: "usd",
    amount_minor: 2900,
    external_price_id: "price_123",
    active: true,
  };

  it("returns no mismatches when DB row and Stripe Price match", () => {
    const remote = new Map<string, StripePriceSnapshot | null>([
      [
        "price_123",
        {
          id: "price_123",
          active: true,
          unit_amount: 2900,
          currency: "usd",
          recurring: { interval: "month" },
        },
      ],
    ]);

    expect(verifyStripeCatalogRows([baseRow], remote)).toEqual([]);
  });

  it("detects unit_amount, currency, interval, inactive, and missing external_price_id drift", () => {
    const rows: CatalogStripeRow[] = [
      baseRow,
      { ...baseRow, id: "uuid-2", external_price_id: null },
    ];
    const remote = new Map<string, StripePriceSnapshot | null>([
      [
        "price_123",
        {
          id: "price_123",
          active: false,
          unit_amount: 3900,
          currency: "brl",
          recurring: { interval: "year" },
        },
      ],
    ]);

    const mismatches = verifyStripeCatalogRows(rows, remote);
    expect(mismatches).toHaveLength(5);
    expect(mismatches.map((m) => m.reason)).toEqual(
      expect.arrayContaining([
        "Stripe price is inactive remotely",
        "unit_amount mismatch: DB=2900, Stripe=3900",
        "currency mismatch: DB=usd, Stripe=brl",
        "recurring.interval mismatch: DB=month, Stripe=year",
        "Missing external_price_id on active Stripe catalog row",
      ])
    );
  });
});
