import type { SupabaseClient } from "@supabase/supabase-js";

import BillingRepository from "@/services/billing";

function mockSupabaseWithRows(rows: unknown[]) {
  const order = jest.fn().mockResolvedValue({ data: rows, error: null });
  const eq = jest.fn().mockReturnValue({ order });
  const select = jest.fn().mockReturnValue({ eq });
  const from = jest.fn().mockReturnValue({ select });
  return { from } as unknown as SupabaseClient;
}

describe("BillingRepository.getLatestSubscription", () => {
  it("prefers higher tier_rank among active eligible subscriptions", async () => {
    const future = new Date(Date.now() + 86_400_000).toISOString();
    const olderTs = "2026-12-01T00:00:00.000Z";
    const newerTs = "2026-12-10T00:00:00.000Z";

    const repo = new BillingRepository(
      mockSupabaseWithRows([
        {
          org_id: "org-1",
          provider: "stripe",
          external_subscription_id: "sub_starter",
          external_price_id: "price_starter",
          plan: "starter",
          status: "active",
          current_period_start: olderTs,
          current_period_end: future,
          cancel_at_period_end: false,
          past_due_since: null,
          updated_at: newerTs,
        },
        {
          org_id: "org-1",
          provider: "stripe",
          external_subscription_id: "sub_pro",
          external_price_id: "price_pro",
          plan: "pro",
          status: "active",
          current_period_start: olderTs,
          current_period_end: future,
          cancel_at_period_end: true,
          past_due_since: null,
          updated_at: olderTs,
        },
      ])
    );

    const sub = await repo.getLatestSubscription("org-1");
    expect(sub?.external_subscription_id).toBe("sub_pro");
  });

  it("ignores expired cancel_at_period_end and expired past_due subscriptions when another is valid", async () => {
    const past = new Date(Date.now() - 86_400_000).toISOString();
    const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000).toISOString();
    const nowIso = new Date().toISOString();

    const repo = new BillingRepository(
      mockSupabaseWithRows([
        {
          org_id: "org-1",
          provider: "asaas",
          external_subscription_id: "sub_ended",
          external_price_id: "p1",
          plan: "pro",
          status: "active",
          current_period_start: tenDaysAgo,
          current_period_end: past,
          cancel_at_period_end: true,
          past_due_since: null,
          updated_at: nowIso,
        },
        {
          org_id: "org-1",
          provider: "asaas",
          external_subscription_id: "sub_past_due_old",
          external_price_id: "p2",
          plan: "creator",
          status: "past_due",
          current_period_start: tenDaysAgo,
          current_period_end: past,
          cancel_at_period_end: false,
          past_due_since: tenDaysAgo,
          updated_at: nowIso,
        },
        {
          org_id: "org-1",
          provider: "stripe",
          external_subscription_id: "sub_valid",
          external_price_id: "p3",
          plan: "starter",
          status: "active",
          current_period_start: tenDaysAgo,
          current_period_end: null,
          cancel_at_period_end: false,
          past_due_since: null,
          updated_at: tenDaysAgo,
        },
      ])
    );

    const sub = await repo.getLatestSubscription("org-1");
    expect(sub?.external_subscription_id).toBe("sub_valid");
  });
});
