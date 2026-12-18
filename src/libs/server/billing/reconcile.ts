import type { SupabaseClient } from "@supabase/supabase-js";

import { supabaseAdminClient } from "@/libs/supabase/admin";
import BillingRepository from "@/services/billing";

import { BillingProviderId, PaymentGateway } from "./types";

import { getPaymentGateway } from "./index";

export type ReconcileResult = {
  checked: number;
  updated: number;
  canceledMissing: number;
  skippedUnconfigured: number;
  errors: { subscriptionId: string; provider: BillingProviderId; error: string }[];
  expiredAttempts: number;
};

export async function runBillingReconciliation(
  deps: {
    supabase?: SupabaseClient;
    repo?: BillingRepository;
    gatewayResolver?: (provider: BillingProviderId) => PaymentGateway;
  } = {}
): Promise<ReconcileResult> {
  const supabase = deps.supabase ?? supabaseAdminClient;
  const repo = deps.repo ?? new BillingRepository(supabase);
  const resolveGateway = deps.gatewayResolver ?? ((id) => getPaymentGateway(id));

  const subs = await repo.listNonTerminalSubscriptions();

  let updated = 0;
  let canceledMissing = 0;
  let skippedUnconfigured = 0;
  const errors: { subscriptionId: string; provider: BillingProviderId; error: string }[] = [];

  // Step 1: Reconcile all non-terminal subscriptions against provider source of truth.
  for (const row of subs) {
    let gateway: PaymentGateway;
    try {
      gateway = resolveGateway(row.provider);
    } catch {
      skippedUnconfigured += 1;
      continue;
    }

    try {
      const remote = await gateway.fetchSubscription(row.external_subscription_id);
      if (!remote) {
        await repo.applySubscriptionSnapshot(row.org_id, row.provider, {
          externalId: row.external_subscription_id,
          externalCustomerId: "",
          externalPriceId: row.external_price_id,
          planId: row.plan,
          planPriceId: row.plan_price_id ?? null,
          status: "canceled",
          currentPeriodStart: row.current_period_start,
          currentPeriodEnd: row.current_period_end,
          cancelAtPeriodEnd: false,
          pendingInvoiceUrl: null,
        });
        canceledMissing += 1;
        continue;
      }

      let resolvedPlanId = remote.planId ?? row.plan;
      let resolvedPriceId = remote.planPriceId ?? row.plan_price_id ?? null;
      if (remote.externalPriceId) {
        const byExternal = await repo.findCatalogPriceByExternalId(
          row.provider,
          remote.externalPriceId
        );
        if (byExternal) {
          resolvedPlanId = byExternal.planId;
          resolvedPriceId = byExternal.id;
        }
      }

      await repo.applySubscriptionSnapshot(row.org_id, row.provider, {
        ...remote,
        planId: resolvedPlanId,
        planPriceId: resolvedPriceId,
      });
      updated += 1;
    } catch (err) {
      errors.push({
        subscriptionId: row.external_subscription_id,
        provider: row.provider,
        error: err instanceof Error ? err.message : "Reconciliation failed",
      });
    }
  }

  // Step 2: Asaas dunning inactivation & TTL incomplete cancellation will plug in here in Phase 4.

  // Step 3: Abandon expired checkout_attempts locks.
  const expiredAttempts = await repo.expireStaleCheckoutAttempts();

  return {
    checked: subs.length,
    updated,
    canceledMissing,
    skippedUnconfigured,
    errors,
    expiredAttempts,
  };
}
