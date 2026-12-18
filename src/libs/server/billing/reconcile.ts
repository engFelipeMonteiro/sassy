import type { SupabaseClient } from "@supabase/supabase-js";

import { supabaseAdminClient } from "@/libs/supabase/admin";
import BillingRepository from "@/services/billing";

import { AsaasGateway } from "./asaas";
import { BillingProviderId, PaymentGateway } from "./types";

import { getPaymentGateway } from "./index";

export type ReconcileResult = {
  checked: number;
  updated: number;
  canceledMissing: number;
  dunningInactivated: number;
  incompleteExpired: number;
  skippedUnconfigured: number;
  errors: { subscriptionId: string; provider: BillingProviderId; error: string }[];
  expiredAttempts: number;
};

type DunningCapableGateway = Pick<
  AsaasGateway,
  "inactivateForDunning" | "deleteIncompleteSubscription"
>;

function isAsaasCapable(gateway: PaymentGateway): gateway is PaymentGateway & DunningCapableGateway {
  return (
    gateway.id === "asaas" &&
    typeof (gateway as unknown as DunningCapableGateway).inactivateForDunning === "function" &&
    typeof (gateway as unknown as DunningCapableGateway).deleteIncompleteSubscription === "function"
  );
}

/**
 * Daily billing reconciliation (`BIL-REC-01`), strictly ordered:
 *  1. Reconcile every non-terminal subscription against the gateway.
 *  2. Inactivate Asaas `past_due` subscriptions exceeding `past_due_grace_days` (dunning).
 *  3. Expire stale `checkout_attempts` and abandon Asaas `incomplete` subscriptions past `incomplete_ttl_days`.
 */
export async function runBillingReconciliation(
  deps: {
    supabase?: SupabaseClient;
    repo?: BillingRepository;
    gatewayResolver?: (provider: BillingProviderId) => PaymentGateway;
    now?: () => number;
  } = {}
): Promise<ReconcileResult> {
  const supabase = deps.supabase ?? supabaseAdminClient;
  const repo = deps.repo ?? new BillingRepository(supabase);
  const resolveGateway = deps.gatewayResolver ?? ((id) => getPaymentGateway(id));
  const nowFn = deps.now ?? (() => Date.now());

  const [subs, settings] = await Promise.all([
    repo.listNonTerminalSubscriptions(),
    repo.getBillingSettings(),
  ]);

  let updated = 0;
  let canceledMissing = 0;
  let dunningInactivated = 0;
  let incompleteExpired = 0;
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
      let scheduledPlanPriceIdUpdate: string | null | undefined = undefined;

      if (row.scheduled_plan_price_id && remote.status === "active") {
        const prevEndMs = row.current_period_end ? Date.parse(row.current_period_end) : 0;
        const newStartMs = remote.currentPeriodStart ? Date.parse(remote.currentPeriodStart) : 0;
        if (prevEndMs > 0 && (newStartMs >= prevEndMs || nowFn() >= prevEndMs)) {
          const scheduledPrice = await repo.getCatalogPriceById(row.scheduled_plan_price_id, {
            activeOnly: false,
          });
          if (scheduledPrice && scheduledPrice.provider === row.provider) {
            resolvedPlanId = scheduledPrice.planId;
            resolvedPriceId = scheduledPrice.id;
            scheduledPlanPriceIdUpdate = null;
          }
        }
      }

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
        ...(scheduledPlanPriceIdUpdate !== undefined
          ? { scheduledPlanPriceId: scheduledPlanPriceIdUpdate }
          : {}),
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

  // Re-fetch post-reconciliation states so dunning & expiration only act on confirmed states.
  const refreshedSubs = await repo.listNonTerminalSubscriptions();
  const nowMs = nowFn();
  const graceMs = settings.past_due_grace_days * 24 * 60 * 60 * 1000;
  const incompleteTtlMs = settings.incomplete_ttl_days * 24 * 60 * 60 * 1000;

  // Step 2: Dunning inactivation for Asaas past_due beyond past_due_grace_days.
  for (const row of refreshedSubs) {
    if (row.provider !== "asaas" || row.status !== "past_due" || !row.past_due_since) {
      continue;
    }
    if (Date.parse(row.past_due_since) + graceMs > nowMs) {
      continue;
    }

    let gateway: PaymentGateway;
    try {
      gateway = resolveGateway("asaas");
    } catch {
      continue;
    }
    if (!isAsaasCapable(gateway)) continue;

    try {
      await gateway.inactivateForDunning(row.external_subscription_id);
      const after = await gateway.fetchSubscription(row.external_subscription_id);
      if (after) {
        await repo.applySubscriptionSnapshot(row.org_id, "asaas", {
          ...after,
          planId: after.planId ?? row.plan,
          planPriceId: after.planPriceId ?? row.plan_price_id ?? null,
          inactivationReason: "dunning",
        });
      }
      dunningInactivated += 1;
    } catch (err) {
      errors.push({
        subscriptionId: row.external_subscription_id,
        provider: "asaas",
        error: err instanceof Error ? err.message : "Dunning inactivation failed",
      });
    }
  }

  // Step 3: Expire stale checkout_attempts and abandon Asaas incomplete subscriptions past TTL.
  const expiredAttempts = await repo.expireStaleCheckoutAttempts();

  for (const row of refreshedSubs) {
    if (row.provider !== "asaas" || row.status !== "incomplete") {
      continue;
    }
    const createdMs = row.created_at ? Date.parse(row.created_at) : Date.parse(row.updated_at);
    if (!Number.isFinite(createdMs) || createdMs + incompleteTtlMs > nowMs) {
      continue;
    }

    let gateway: PaymentGateway;
    try {
      gateway = resolveGateway("asaas");
    } catch {
      continue;
    }
    if (!isAsaasCapable(gateway)) continue;

    try {
      const current = await gateway.fetchSubscription(row.external_subscription_id);
      if (current && current.status !== "incomplete") {
        await repo.applySubscriptionSnapshot(row.org_id, "asaas", {
          ...current,
          planId: current.planId ?? row.plan,
          planPriceId: current.planPriceId ?? row.plan_price_id ?? null,
        });
        continue;
      }

      await gateway.deleteIncompleteSubscription(row.external_subscription_id);
      await repo.applySubscriptionSnapshot(row.org_id, "asaas", {
        externalId: row.external_subscription_id,
        externalCustomerId: current?.externalCustomerId ?? "",
        externalPriceId: null,
        planId: row.plan,
        planPriceId: row.plan_price_id ?? null,
        status: "canceled",
        currentPeriodStart: row.current_period_start,
        currentPeriodEnd: row.current_period_end,
        cancelAtPeriodEnd: false,
        pendingInvoiceUrl: null,
      });
      incompleteExpired += 1;
    } catch (err) {
      errors.push({
        subscriptionId: row.external_subscription_id,
        provider: "asaas",
        error: err instanceof Error ? err.message : "Incomplete expiration failed",
      });
    }
  }

  return {
    checked: subs.length,
    updated,
    canceledMissing,
    dunningInactivated,
    incompleteExpired,
    skippedUnconfigured,
    errors,
    expiredAttempts,
  };
}
