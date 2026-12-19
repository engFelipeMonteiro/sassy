export type CatalogStripeRow = {
  id: string;
  plan_id: string;
  interval: "month" | "year";
  currency: string;
  amount_minor: number;
  external_price_id: string | null;
  active: boolean;
};

export type StripePriceSnapshot = {
  id: string;
  active: boolean;
  unit_amount: number | null;
  currency: string;
  recurring?: { interval?: string | null } | null;
};

export type CatalogMismatch = {
  planPriceId: string;
  planId: string;
  externalPriceId: string | null;
  reason: string;
};

/**
 * Pure comparator between active Stripe catalog rows in Postgres (`public.plan_prices`)
 * and retrieved Stripe Price objects (`BIL-CAT-01.5`).
 */
export function verifyStripeCatalogRows(
  rows: CatalogStripeRow[],
  stripePricesById: Map<string, StripePriceSnapshot | null>
): CatalogMismatch[] {
  const mismatches: CatalogMismatch[] = [];

  for (const row of rows) {
    if (!row.active) continue;

    if (!row.external_price_id) {
      mismatches.push({
        planPriceId: row.id,
        planId: row.plan_id,
        externalPriceId: null,
        reason: "Missing external_price_id on active Stripe catalog row",
      });
      continue;
    }

    const remote = stripePricesById.get(row.external_price_id);
    if (!remote) {
      mismatches.push({
        planPriceId: row.id,
        planId: row.plan_id,
        externalPriceId: row.external_price_id,
        reason: "Stripe price not found",
      });
      continue;
    }

    if (!remote.active) {
      mismatches.push({
        planPriceId: row.id,
        planId: row.plan_id,
        externalPriceId: row.external_price_id,
        reason: "Stripe price is inactive remotely",
      });
    }

    if (remote.unit_amount !== Number(row.amount_minor)) {
      mismatches.push({
        planPriceId: row.id,
        planId: row.plan_id,
        externalPriceId: row.external_price_id,
        reason: `unit_amount mismatch: DB=${row.amount_minor}, Stripe=${remote.unit_amount}`,
      });
    }

    if (remote.currency.toLowerCase() !== row.currency.toLowerCase()) {
      mismatches.push({
        planPriceId: row.id,
        planId: row.plan_id,
        externalPriceId: row.external_price_id,
        reason: `currency mismatch: DB=${row.currency}, Stripe=${remote.currency}`,
      });
    }

    if (remote.recurring?.interval !== row.interval) {
      mismatches.push({
        planPriceId: row.id,
        planId: row.plan_id,
        externalPriceId: row.external_price_id,
        reason: `recurring.interval mismatch: DB=${row.interval}, Stripe=${remote.recurring?.interval ?? "null"}`,
      });
    }
  }

  return mismatches;
}
