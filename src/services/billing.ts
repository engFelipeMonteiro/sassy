import { SupabaseClient } from "@supabase/supabase-js";

import { BillingProviderId, CatalogPrice, NormalizedSubscription } from "@/libs/server/billing";

export type SubscriptionRecord = {
  org_id: string;
  provider: BillingProviderId;
  external_subscription_id: string;
  external_price_id: string | null;
  plan_price_id?: string | null;
  scheduled_plan_price_id?: string | null;
  pending_upgrade_payment_id?: string | null;
  pending_upgrade_price_id?: string | null;
  plan: string;
  status: string;
  current_period_start: string | null;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
  past_due_since: string | null;
  pending_invoice_url?: string | null;
  inactivation_reason?: "dunning" | "user_cancel" | null;
  created_at?: string;
  updated_at: string;
  plans?: { tier_rank?: number | null } | { tier_rank?: number | null }[] | null;
};

export type OrgBillingProfileRecord = {
  org_id: string;
  tax_id: string;
  tax_id_type: "cpf" | "cnpj";
  updated_by: string | null;
  updated_at: string;
};

export type BillingSettingsRecord = {
  past_due_grace_days: number;
  incomplete_ttl_days: number;
};

export type BeginCheckoutAttemptResult = {
  status: "ok" | "already_subscribed" | "checkout_in_progress";
  attempt_id: string | null;
  previous_external_ref: string | null;
};

export type DomainOutboxInput = {
  event_type: string;
  dedupe_key: string;
  payload: Record<string, unknown>;
};

export type DomainOutboxRow = {
  id: string;
  event_type: string;
  dedupe_key: string;
  payload: Record<string, unknown>;
  status: "pending" | "processing" | "sent" | "failed";
  attempts: number;
  last_error: string | null;
  next_attempt_at: string;
  locked_at: string | null;
  processed_at: string | null;
  created_at: string;
};

export type ClaimedBillingEventRow = {
  provider: BillingProviderId;
  external_event_id: string;
  type: string;
  payload: Record<string, unknown>;
  status: "processing" | "processed" | "failed";
  attempts: number;
  last_error: string | null;
  locked_at: string;
  next_retry_at: string | null;
};

export type BillingOperationalMetrics = {
  failedEventsByProvider: Record<string, number>;
  oldestProcessingAgeSeconds: number | null;
  pendingOutboxCount: number;
};

type RawPlanPriceRow = {
  id: string;
  plan_id: string;
  provider: BillingProviderId;
  interval: "month" | "year";
  currency: string;
  amount_minor: number;
  external_price_id: string | null;
  active: boolean;
  plans:
    | { name: string; active: boolean; sort_order?: number }
    | { name: string; active: boolean; sort_order?: number }[]
    | null;
};

const PLAN_RANK: Record<string, number> = {
  pro: 30,
  creator: 20,
  starter: 10,
};

const DEFAULT_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

function extractTierRank(row: SubscriptionRecord): number {
  const joined = Array.isArray(row.plans) ? row.plans[0] : row.plans;
  if (joined && typeof joined.tier_rank === "number") {
    return joined.tier_rank;
  }
  return PLAN_RANK[row.plan] ?? 0;
}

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

function mapCatalogPrice(row: RawPlanPriceRow): CatalogPrice | null {
  const planObj = Array.isArray(row.plans) ? row.plans[0] : row.plans;
  if (!planObj) return null;
  return {
    id: row.id,
    planId: row.plan_id,
    planName: planObj.name,
    provider: row.provider,
    interval: row.interval,
    currency: row.currency.toLowerCase(),
    amountMinor: Number(row.amount_minor),
    externalPriceId: row.external_price_id,
    active: row.active,
  };
}

const SUBSCRIPTION_SELECT_COLS =
  "org_id, provider, external_subscription_id, external_price_id, plan_price_id, scheduled_plan_price_id, pending_upgrade_payment_id, pending_upgrade_price_id, plan, status, current_period_start, current_period_end, cancel_at_period_end, past_due_since, pending_invoice_url, inactivation_reason, created_at, updated_at";

/**
 * DB access for billing, versioned catalog, checkout concurrency locks,
 * webhook event claim state machine and domain outbox.
 */
export default class BillingRepository {
  constructor(private supabase: SupabaseClient) {}

  async getLatestSubscription(orgId: string): Promise<SubscriptionRecord | null> {
    const { data, error } = await this.supabase
      .from("subscriptions")
      .select(`${SUBSCRIPTION_SELECT_COLS}, plans(tier_rank)`)
      .eq("org_id", orgId)
      .order("updated_at", { ascending: false });
    if (error) throw error;

    const rows = (data ?? []) as SubscriptionRecord[];
    if (rows.length === 0) return null;

    const nowMs = Date.now();
    const eligible = rows.filter((row) => isEligibleSubscription(row, nowMs));
    if (eligible.length > 0) {
      eligible.sort((a, b) => {
        const rankDiff = extractTierRank(b) - extractTierRank(a);
        if (rankDiff !== 0) return rankDiff;
        return Date.parse(b.updated_at) - Date.parse(a.updated_at);
      });
      return eligible[0];
    }

    return rows[0];
  }

  async findSubscriptionByExternalId(
    provider: BillingProviderId,
    externalSubscriptionId: string
  ): Promise<SubscriptionRecord | null> {
    const { data, error } = await this.supabase
      .from("subscriptions")
      .select(SUBSCRIPTION_SELECT_COLS)
      .eq("provider", provider)
      .eq("external_subscription_id", externalSubscriptionId)
      .maybeSingle();
    if (error) throw error;
    return (data as SubscriptionRecord | null) ?? null;
  }

  async findSubscriptionByUpgradePaymentId(
    paymentId: string
  ): Promise<SubscriptionRecord | null> {
    const { data, error } = await this.supabase
      .from("subscriptions")
      .select(SUBSCRIPTION_SELECT_COLS)
      .eq("pending_upgrade_payment_id", paymentId)
      .maybeSingle();
    if (error) throw error;
    return (data as SubscriptionRecord | null) ?? null;
  }

  async listNonTerminalSubscriptions(): Promise<SubscriptionRecord[]> {
    const { data, error } = await this.supabase
      .from("subscriptions")
      .select(SUBSCRIPTION_SELECT_COLS)
      .in("status", ["incomplete", "active", "past_due", "paused"])
      .order("updated_at", { ascending: true });
    if (error) throw error;
    return (data ?? []) as SubscriptionRecord[];
  }

  async updateSubscriptionFields(
    provider: BillingProviderId,
    externalSubscriptionId: string,
    fields: Partial<{
      plan: string;
      plan_price_id: string | null;
      scheduled_plan_price_id: string | null;
      pending_upgrade_payment_id: string | null;
      pending_upgrade_price_id: string | null;
      pending_invoice_url: string | null;
      inactivation_reason: "dunning" | "user_cancel" | null;
      status: string;
    }>
  ): Promise<void> {
    const { error } = await this.supabase
      .from("subscriptions")
      .update({ ...fields, updated_at: new Date().toISOString() })
      .eq("provider", provider)
      .eq("external_subscription_id", externalSubscriptionId);
    if (error) throw error;
  }

  async getBillingSettings(): Promise<BillingSettingsRecord> {
    const { data, error } = await this.supabase
      .from("billing_settings")
      .select("past_due_grace_days, incomplete_ttl_days")
      .eq("id", true)
      .maybeSingle();
    if (error) throw error;
    return {
      past_due_grace_days: data?.past_due_grace_days ?? 7,
      incomplete_ttl_days: data?.incomplete_ttl_days ?? 7,
    };
  }

  async getOrgBillingProfile(orgId: string): Promise<OrgBillingProfileRecord | null> {
    const { data, error } = await this.supabase
      .from("org_billing_profiles")
      .select("org_id, tax_id, tax_id_type, updated_by, updated_at")
      .eq("org_id", orgId)
      .maybeSingle();
    if (error) throw error;
    return (data as OrgBillingProfileRecord | null) ?? null;
  }

  async upsertOrgBillingProfile(
    orgId: string,
    taxId: string,
    taxIdType: "cpf" | "cnpj",
    updatedBy: string
  ): Promise<void> {
    const { error } = await this.supabase.from("org_billing_profiles").upsert(
      {
        org_id: orgId,
        tax_id: taxId,
        tax_id_type: taxIdType,
        updated_by: updatedBy,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "org_id" }
    );
    if (error) throw error;
  }

  async listActiveCatalogPrices(provider: BillingProviderId, currency?: string): Promise<CatalogPrice[]> {
    let query = this.supabase
      .from("plan_prices")
      .select("id, plan_id, provider, interval, currency, amount_minor, external_price_id, active, plans!inner(name, active, sort_order)")
      .eq("provider", provider)
      .eq("active", true)
      .eq("plans.active", true);

    if (currency) {
      query = query.eq("currency", currency.toLowerCase());
    }

    const { data, error } = await query;
    if (error) throw error;

    const rows = (data ?? []) as RawPlanPriceRow[];
    rows.sort((a, b) => {
      const aPlan = Array.isArray(a.plans) ? a.plans[0] : a.plans;
      const bPlan = Array.isArray(b.plans) ? b.plans[0] : b.plans;
      return (aPlan?.sort_order ?? 0) - (bPlan?.sort_order ?? 0);
    });

    return rows.map(mapCatalogPrice).filter((p): p is CatalogPrice => p !== null);
  }

  async getCatalogPriceById(
    id: string,
    opts: { activeOnly?: boolean } = {}
  ): Promise<CatalogPrice | null> {
    let query = this.supabase
      .from("plan_prices")
      .select("id, plan_id, provider, interval, currency, amount_minor, external_price_id, active, plans!inner(name, active)")
      .eq("id", id);

    if (opts.activeOnly) {
      query = query.eq("active", true).eq("plans.active", true);
    }

    const { data, error } = await query.maybeSingle();
    if (error) throw error;
    if (!data) return null;
    return mapCatalogPrice(data as RawPlanPriceRow);
  }

  async findCatalogPriceByExternalId(
    provider: BillingProviderId,
    externalPriceId: string
  ): Promise<CatalogPrice | null> {
    const { data, error } = await this.supabase
      .from("plan_prices")
      .select("id, plan_id, provider, interval, currency, amount_minor, external_price_id, active, plans!inner(name, active)")
      .eq("provider", provider)
      .eq("external_price_id", externalPriceId)
      .maybeSingle();
    if (error) throw error;
    if (!data) return null;
    return mapCatalogPrice(data as RawPlanPriceRow);
  }

  async planExists(planId: string): Promise<boolean> {
    const { data, error } = await this.supabase
      .from("plans")
      .select("id")
      .eq("id", planId)
      .maybeSingle();
    if (error) throw error;
    return Boolean(data?.id);
  }

  async beginCheckoutAttempt(
    orgId: string,
    provider: BillingProviderId,
    planPriceId: string
  ): Promise<BeginCheckoutAttemptResult> {
    const { data, error } = await this.supabase.rpc("begin_checkout_attempt", {
      p_org_id: orgId,
      p_provider: provider,
      p_plan_price_id: planPriceId,
    });
    if (error) throw error;
    return data as BeginCheckoutAttemptResult;
  }

  async completeCheckoutAttempt(attemptId: string, externalRef: string): Promise<void> {
    const { error } = await this.supabase.rpc("complete_checkout_attempt", {
      p_attempt_id: attemptId,
      p_external_ref: externalRef,
    });
    if (error) throw error;
  }

  async failCheckoutAttempt(attemptId: string): Promise<void> {
    const { error } = await this.supabase.rpc("fail_checkout_attempt", {
      p_attempt_id: attemptId,
    });
    if (error) throw error;
  }

  async expireStaleCheckoutAttempts(): Promise<number> {
    const { data, error } = await this.supabase.rpc("expire_stale_checkout_attempts");
    if (error) throw error;
    return Number(data ?? 0);
  }

  async registerPendingSubscription(input: {
    orgId: string;
    provider: BillingProviderId;
    externalSubscriptionId: string;
    plan: string;
    planPriceId: string;
    externalPriceId: string | null;
    pendingInvoiceUrl: string | null;
  }): Promise<boolean> {
    const { data, error } = await this.supabase.rpc("register_pending_subscription", {
      p_org_id: input.orgId,
      p_provider: input.provider,
      p_external_subscription_id: input.externalSubscriptionId,
      p_plan: input.plan,
      p_plan_price_id: input.planPriceId,
      p_external_price_id: input.externalPriceId,
      p_pending_invoice_url: input.pendingInvoiceUrl,
    });
    if (error) throw error;
    return Boolean(data);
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

  /**
   * Atomically claims an event for processing.
   * Returns `attempts` (>= 1) when claimed, or `null` when already processed / actively locked.
   */
  async claimBillingEvent(
    provider: BillingProviderId,
    eventId: string,
    type: string,
    payload: Record<string, unknown>
  ): Promise<number | null> {
    const { data, error } = await this.supabase.rpc("claim_billing_event", {
      p_provider: provider,
      p_event_id: eventId,
      p_type: type,
      p_payload: payload,
    });
    if (error) throw error;
    return typeof data === "number" ? data : null;
  }

  async completeBillingEvent(provider: BillingProviderId, eventId: string): Promise<void> {
    const { error } = await this.supabase.rpc("complete_billing_event", {
      p_provider: provider,
      p_event_id: eventId,
    });
    if (error) throw error;
  }

  async failBillingEvent(
    provider: BillingProviderId,
    eventId: string,
    errorMessage: string,
    retryDelaySeconds: number | null = 60
  ): Promise<void> {
    const { error } = await this.supabase.rpc("fail_billing_event", {
      p_provider: provider,
      p_event_id: eventId,
      p_error: errorMessage,
      p_retry_delay_seconds: retryDelaySeconds,
    });
    if (error) throw error;
  }

  async claimRetryableBillingEvents(limit = 25, maxAttempts = 10): Promise<ClaimedBillingEventRow[]> {
    const { data, error } = await this.supabase.rpc("claim_retryable_billing_events", {
      p_limit: limit,
      p_max_attempts: maxAttempts,
    });
    if (error) throw error;
    return (data ?? []) as ClaimedBillingEventRow[];
  }

  async applySubscriptionSnapshot(
    orgId: string,
    provider: BillingProviderId,
    sub: NormalizedSubscription,
    outbox: DomainOutboxInput[] = []
  ): Promise<void> {
    if (!sub.planId) {
      throw new Error("Cannot persist subscription snapshot without resolved planId");
    }

    const snapshot: Record<string, unknown> = {
      external_id: sub.externalId,
      external_price_id: sub.externalPriceId,
      plan_price_id: sub.planPriceId,
      plan: sub.planId,
      status: sub.status,
      current_period_start: sub.currentPeriodStart,
      current_period_end: sub.currentPeriodEnd,
      cancel_at_period_end: sub.cancelAtPeriodEnd,
      pending_invoice_url: sub.pendingInvoiceUrl,
    };

    if (sub.inactivationReason !== undefined) {
      snapshot.inactivation_reason = sub.inactivationReason;
    }
    if (sub.scheduledPlanPriceId !== undefined) {
      snapshot.scheduled_plan_price_id = sub.scheduledPlanPriceId;
    }
    if (sub.pendingUpgradePaymentId !== undefined) {
      snapshot.pending_upgrade_payment_id = sub.pendingUpgradePaymentId;
    }
    if (sub.pendingUpgradePriceId !== undefined) {
      snapshot.pending_upgrade_price_id = sub.pendingUpgradePriceId;
    }

    const { error } = await this.supabase.rpc("apply_subscription_snapshot", {
      p_org_id: orgId,
      p_provider: provider,
      p_snapshot: snapshot,
      p_outbox: outbox,
    });
    if (error) throw error;
  }

  async claimOutboxBatch(limit = 25, maxAttempts = 10): Promise<DomainOutboxRow[]> {
    const { data, error } = await this.supabase.rpc("claim_outbox_batch", {
      p_limit: limit,
      p_max_attempts: maxAttempts,
    });
    if (error) throw error;
    return (data ?? []) as DomainOutboxRow[];
  }

  async completeOutboxItem(id: string): Promise<void> {
    const { error } = await this.supabase
      .from("domain_outbox")
      .update({
        status: "sent",
        processed_at: new Date().toISOString(),
        last_error: null,
      })
      .eq("id", id);
    if (error) throw error;
  }

  async failOutboxItem(
    id: string,
    errorMessage: string,
    retryDelaySeconds: number | null = 60
  ): Promise<void> {
    const nextAttemptAt =
      retryDelaySeconds === null
        ? new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString()
        : new Date(Date.now() + Math.max(retryDelaySeconds, 1) * 1000).toISOString();

    const { error } = await this.supabase
      .from("domain_outbox")
      .update({
        status: "failed",
        last_error: errorMessage.slice(0, 1000),
        next_attempt_at: nextAttemptAt,
      })
      .eq("id", id);
    if (error) throw error;
  }

  async getOperationalMetrics(): Promise<BillingOperationalMetrics> {
    const [{ data: failedRows, error: failedErr }, { data: oldestProcessing, error: procErr }, { count: outboxCount, error: outboxErr }] =
      await Promise.all([
        this.supabase.from("billing_events").select("provider").eq("status", "failed"),
        this.supabase
          .from("billing_events")
          .select("locked_at")
          .eq("status", "processing")
          .order("locked_at", { ascending: true })
          .limit(1)
          .maybeSingle(),
        this.supabase
          .from("domain_outbox")
          .select("id", { count: "exact", head: true })
          .in("status", ["pending", "failed"]),
      ]);

    if (failedErr) throw failedErr;
    if (procErr) throw procErr;
    if (outboxErr) throw outboxErr;

    const failedEventsByProvider: Record<string, number> = {};
    for (const row of (failedRows ?? []) as { provider: string }[]) {
      failedEventsByProvider[row.provider] = (failedEventsByProvider[row.provider] ?? 0) + 1;
    }

    const oldestProcessingAgeSeconds = oldestProcessing?.locked_at
      ? Math.max(0, Math.floor((Date.now() - Date.parse(oldestProcessing.locked_at)) / 1000))
      : null;

    return {
      failedEventsByProvider,
      oldestProcessingAgeSeconds,
      pendingOutboxCount: outboxCount ?? 0,
    };
  }
}
