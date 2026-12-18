import { SupabaseClient } from "@supabase/supabase-js";

import { BillingProviderId, NormalizedSubscription } from "@/libs/server/billing";

export type SubscriptionRecord = {
  org_id: string;
  provider: BillingProviderId;
  external_subscription_id: string;
  external_price_id: string;
  plan: string;
  status: string;
  current_period_start: string | null;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
  past_due_since: string | null;
  updated_at: string;
};

const PLAN_RANK: Record<string, number> = {
  pro: 30,
  creator: 20,
  starter: 10,
};

const DEFAULT_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

function isEligibleSubscription(sub: SubscriptionRecord, nowMs: number): boolean {
  if (sub.status === "active" || sub.status === "trialing") {
    if (sub.cancel_at_period_end && sub.current_period_end && Date.parse(sub.current_period_end) <= nowMs) {
      return false;
    }
    return true;
  }
  if (sub.status === "past_due" && sub.past_due_since) {
    return Date.parse(sub.past_due_since) + DEFAULT_GRACE_MS > nowMs;
  }
  return false;
}

/**
 * DB access for billing. Writes require the SECRET-key client (webhook /
 * checkout). Reads with the user client are limited by RLS.
 */
export default class BillingRepository {
  constructor(private supabase: SupabaseClient) {}

  async getLatestSubscription(orgId: string): Promise<SubscriptionRecord | null> {
    const { data, error } = await this.supabase
      .from("subscriptions")
      .select(
        "org_id, provider, external_subscription_id, external_price_id, plan, status, current_period_start, current_period_end, cancel_at_period_end, past_due_since, updated_at"
      )
      .eq("org_id", orgId)
      .order("updated_at", { ascending: false });
    if (error) throw error;

    const rows = (data ?? []) as SubscriptionRecord[];
    if (rows.length === 0) return null;

    const nowMs = Date.now();
    const eligible = rows.filter((row) => isEligibleSubscription(row, nowMs));
    if (eligible.length > 0) {
      eligible.sort((a, b) => {
        const rankDiff = (PLAN_RANK[b.plan] ?? 0) - (PLAN_RANK[a.plan] ?? 0);
        if (rankDiff !== 0) return rankDiff;
        return Date.parse(b.updated_at) - Date.parse(a.updated_at);
      });
      return eligible[0];
    }

    return rows[0];
  }

  async upsertSubscription(orgId: string, provider: BillingProviderId, sub: NormalizedSubscription): Promise<void> {
    const { error } = await this.supabase.from("subscriptions").upsert(
      {
        org_id: orgId,
        provider,
        external_subscription_id: sub.externalId,
        external_price_id: sub.externalPriceId,
        plan: sub.plan,
        status: sub.status,
        current_period_start: sub.currentPeriodStart,
        current_period_end: sub.currentPeriodEnd,
        cancel_at_period_end: sub.cancelAtPeriodEnd,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "provider,external_subscription_id" }
    );
    if (error) throw error;
  }

  async getCustomerId(orgId: string, provider: BillingProviderId): Promise<string | null> {
    const { data, error } = await this.supabase
      .from("billing_customers")
      .select("external_id")
      .eq("org_id", orgId)
      .eq("provider", provider)
      .maybeSingle();
    if (error) throw error;
    return data?.external_id ?? null;
  }

  /** Inserts if absent and returns the stored id (handles concurrent checkouts). */
  async saveCustomerId(orgId: string, provider: BillingProviderId, externalId: string): Promise<string> {
    const { error } = await this.supabase
      .from("billing_customers")
      .upsert({ org_id: orgId, provider, external_id: externalId }, { onConflict: "org_id,provider", ignoreDuplicates: true });
    if (error) throw error;
    return (await this.getCustomerId(orgId, provider)) ?? externalId;
  }

  async findOrgByCustomer(provider: BillingProviderId, externalId: string): Promise<string | null> {
    const { data, error } = await this.supabase
      .from("billing_customers")
      .select("org_id")
      .eq("provider", provider)
      .eq("external_id", externalId)
      .maybeSingle();
    if (error) throw error;
    return data?.org_id ?? null;
  }

  /** Returns false if the event was already processed (idempotency). */
  async markEventProcessed(provider: BillingProviderId, eventId: string, type: string): Promise<boolean> {
    const { error } = await this.supabase
      .from("billing_events")
      .insert({ provider, external_event_id: eventId, type });
    if (!error) return true;
    if (error.code === "23505") return false;
    throw error;
  }

  async unmarkEvent(provider: BillingProviderId, eventId: string): Promise<void> {
    await this.supabase.from("billing_events").delete().eq("provider", provider).eq("external_event_id", eventId);
  }
}
