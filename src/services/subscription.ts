import { SupabaseClient } from "@supabase/supabase-js";

import { PaidPlan } from "@/libs/server/plans";

export type SubscriptionRecord = {
  org_id: string;
  stripe_subscription_id: string;
  stripe_price_id: string;
  plan: PaidPlan;
  status: string;
  current_period_start: string | null;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
};

/**
 * Writes require the SECRET-key client (only used in the webhook).
 * Reads work with either client; with the user client RLS limits them to the user's orgs.
 */
export default class SubscriptionService {
  constructor(private supabase: SupabaseClient) {}

  async getLatestForOrg(orgId: string): Promise<SubscriptionRecord | null> {
    const { data, error } = await this.supabase
      .from("subscriptions")
      .select("org_id, stripe_subscription_id, stripe_price_id, plan, status, current_period_start, current_period_end, cancel_at_period_end")
      .eq("org_id", orgId)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) throw error;
    return data as SubscriptionRecord | null;
  }

  async upsert(record: SubscriptionRecord): Promise<void> {
    const { error } = await this.supabase
      .from("subscriptions")
      .upsert({ ...record, updated_at: new Date().toISOString() }, { onConflict: "stripe_subscription_id" });

    if (error) throw error;
  }

  async getOrgStripeCustomerId(orgId: string): Promise<string | null> {
    const { data, error } = await this.supabase
      .from("organizations")
      .select("stripe_customer_id")
      .eq("id", orgId)
      .maybeSingle();

    if (error) throw error;
    return data?.stripe_customer_id ?? null;
  }

  async setOrgStripeCustomerId(orgId: string, customerId: string): Promise<void> {
    const { error } = await this.supabase
      .from("organizations")
      .update({ stripe_customer_id: customerId })
      .eq("id", orgId)
      .is("stripe_customer_id", null);

    if (error) throw error;
  }

  async findOrgIdByCustomer(customerId: string): Promise<string | null> {
    const { data, error } = await this.supabase
      .from("organizations")
      .select("id")
      .eq("stripe_customer_id", customerId)
      .maybeSingle();

    if (error) throw error;
    return data?.id ?? null;
  }

  /** Returns false if the event was already processed (idempotency). */
  async markEventProcessed(eventId: string, type: string): Promise<boolean> {
    const { error } = await this.supabase.from("stripe_events").insert({ id: eventId, type });
    if (!error) return true;
    if (error.code === "23505") return false; // unique_violation
    throw error;
  }

  async unmarkEvent(eventId: string): Promise<void> {
    await this.supabase.from("stripe_events").delete().eq("id", eventId);
  }
}
