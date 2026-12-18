import { NextResponse } from "next/server";

import type { SupabaseClient } from "@supabase/supabase-js";

import { HttpError } from "@/libs/server/http";
import { supabaseAdminClient } from "@/libs/supabase/admin";
import BillingRepository, { DomainOutboxInput } from "@/services/billing";

import { AsaasGateway } from "./asaas";
import { dispatchOutboxBatch } from "./outbox";
import {
  BillingProviderId,
  CatalogPrice,
  NormalizedEvent,
  NormalizedSubscription,
  PaymentGateway,
} from "./types";

import { getPaymentGateway } from "./index";

export const MAX_WEBHOOK_ATTEMPTS = 10;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function computeWebhookRetryDelaySeconds(attempts: number): number {
  return Math.min(60 * Math.pow(2, Math.max(0, attempts - 1)), 3600);
}

/**
 * Extracts `orgId` from known `externalReference` formats:
 *  - `<orgUuid>` (Stripe client_reference_id / metadata.orgId)
 *  - `<orgUuid>:<planPriceUuid>` (Asaas subscription changePlan / checkout)
 *  - `upgrade:<orgUuid>:<externalSubId>:<planPriceUuid>` (Asaas prorated upgrade)
 */
export function extractOrgIdFromExternalReference(ref: string | null | undefined): string | null {
  if (!ref) return null;
  const trimmed = ref.trim();
  if (UUID_REGEX.test(trimmed)) return trimmed;

  const parts = trimmed.split(":");
  if (parts[0] === "upgrade" && parts[1] && UUID_REGEX.test(parts[1])) {
    return parts[1];
  }
  if (parts[0] && UUID_REGEX.test(parts[0])) {
    return parts[0];
  }
  return null;
}

export function extractPlanPriceIdFromExternalReference(ref: string | null | undefined): string | null {
  if (!ref) return null;
  const parts = ref.trim().split(":");
  if (parts[0] === "upgrade" && parts[3] && UUID_REGEX.test(parts[3])) {
    return parts[3];
  }
  if (parts.length >= 2 && parts[1] && UUID_REGEX.test(parts[1])) {
    return parts[1];
  }
  return null;
}

/**
 * Resolves `planId` and `planPriceId` according to BIL-GW-01 priority:
 * 1. `plan_prices` match on `externalPriceId` (including grandfathered inactive rows)
 * 2. Local `subscriptions.plan_price_id` (plus scheduled downgrade promotion on new cycle)
 * 3. `planPriceId` parsed from metadata/externalReference and verified against `plan_prices`
 * 4. Validated `sub.planId` against `public.plans`
 */
async function resolveCatalogIdentifiers(
  repo: BillingRepository,
  providerId: BillingProviderId,
  sub: NormalizedSubscription,
  eventExternalReference: string | null
): Promise<{
  planId: string;
  planPriceId: string | null;
  scheduledPlanPriceId?: string | null;
} | null> {
  if (sub.externalPriceId) {
    const byExternal = await repo.findCatalogPriceByExternalId(providerId, sub.externalPriceId);
    if (byExternal) {
      return { planId: byExternal.planId, planPriceId: byExternal.id };
    }
  }

  const existing = await repo.findSubscriptionByExternalId(providerId, sub.externalId);
  if (existing?.scheduled_plan_price_id && sub.status === "active") {
    const prevEndMs = existing.current_period_end ? Date.parse(existing.current_period_end) : 0;
    const newStartMs = sub.currentPeriodStart ? Date.parse(sub.currentPeriodStart) : 0;
    const rolledToNextCycle = prevEndMs > 0 && (newStartMs >= prevEndMs || Date.now() >= prevEndMs);
    if (rolledToNextCycle) {
      const scheduledPrice = await repo.getCatalogPriceById(existing.scheduled_plan_price_id, {
        activeOnly: false,
      });
      if (scheduledPrice && scheduledPrice.provider === providerId) {
        return {
          planId: scheduledPrice.planId,
          planPriceId: scheduledPrice.id,
          scheduledPlanPriceId: null,
        };
      }
    }
  }

  if (existing?.plan_price_id) {
    const localPrice = await repo.getCatalogPriceById(existing.plan_price_id, { activeOnly: false });
    if (localPrice && localPrice.provider === providerId) {
      return { planId: localPrice.planId, planPriceId: localPrice.id };
    }
  }

  const candidatePriceId =
    sub.planPriceId ?? extractPlanPriceIdFromExternalReference(eventExternalReference);
  if (candidatePriceId) {
    const refPrice = await repo.getCatalogPriceById(candidatePriceId, { activeOnly: false });
    if (refPrice && refPrice.provider === providerId) {
      return { planId: refPrice.planId, planPriceId: refPrice.id };
    }
  }

  if (sub.planId && (await repo.planExists(sub.planId))) {
    return { planId: sub.planId, planPriceId: existing?.plan_price_id ?? null };
  }

  return null;
}

function toStoredEnvelope(event: NormalizedEvent): Record<string, unknown> {
  return {
    externalEventId: event.externalEventId,
    type: event.type,
    subscriptionId: event.subscriptionId,
    customerId: event.customerId,
    externalReference: event.externalReference,
    isActivation: event.isActivation,
    paymentId: event.paymentId ?? null,
    rawPayload: event.rawPayload,
  };
}

export type ProcessClaimedEventResult = {
  outcome: "processed" | "failed" | "dead_letter";
  reason?: string;
};

type UpgradeFinalizer = {
  finalizePaidUpgrade(input: {
    paymentId: string;
    orgId: string;
    externalSubscriptionId: string;
    newPrice: CatalogPrice;
  }): Promise<boolean>;
};

export async function processClaimedBillingEvent(input: {
  providerId: BillingProviderId;
  gateway: PaymentGateway;
  repo: BillingRepository;
  supabase: SupabaseClient;
  event: NormalizedEvent;
  attempts: number;
}): Promise<ProcessClaimedEventResult> {
  const { providerId, gateway, repo, supabase, event, attempts } = input;

  const markFailed = async (
    reason: string,
    permanent = false
  ): Promise<ProcessClaimedEventResult> => {
    const isDeadLetter = permanent || attempts >= MAX_WEBHOOK_ATTEMPTS;
    if (isDeadLetter) {
      console.error(
        `[DEAD_LETTER][webhook:${providerId}] event=${event.externalEventId} type=${event.type} attempts=${attempts}: ${reason}`
      );
    } else {
      console.warn(
        `[webhook:${providerId}] scheduled retry event=${event.externalEventId} attempt=${attempts}: ${reason}`
      );
    }

    await repo
      .failBillingEvent(
        providerId,
        event.externalEventId,
        reason,
        isDeadLetter ? null : computeWebhookRetryDelaySeconds(attempts)
      )
      .catch((e) => console.error(`[webhook:${providerId}] failBillingEvent error`, e));

    return { outcome: isDeadLetter ? "dead_letter" : "failed", reason };
  };

  try {
    // Handle paid ad-hoc prorated upgrade before syncing subscription snapshot (Decision 1A).
    if (
      providerId === "asaas" &&
      event.externalReference?.startsWith("upgrade:") &&
      event.isActivation &&
      event.paymentId
    ) {
      const parts = event.externalReference.split(":");
      const refOrgId = parts[1];
      const refSubId = parts[2];
      const refPriceId = parts[3];

      if (!refOrgId || !refSubId || !refPriceId || !UUID_REGEX.test(refOrgId) || !UUID_REGEX.test(refPriceId)) {
        return await markFailed("MALFORMED_UPGRADE_EXTERNAL_REFERENCE", true);
      }

      const customerOrgId = event.customerId
        ? await repo.findOrgByCustomer(providerId, event.customerId)
        : refOrgId;

      if (!customerOrgId) {
        return await markFailed(`ORG_NOT_FOUND_FOR_CUSTOMER:${event.customerId ?? "unknown"}`);
      }

      if (customerOrgId.toLowerCase() !== refOrgId.toLowerCase()) {
        return await markFailed("EXTERNAL_REFERENCE_ORG_MISMATCH", true);
      }

      const upgradePrice = await repo.getCatalogPriceById(refPriceId, { activeOnly: false });
      if (!upgradePrice) {
        return await markFailed(`UNKNOWN_UPGRADE_PRICE:${refPriceId}`);
      }

      if (gateway instanceof AsaasGateway || "finalizePaidUpgrade" in gateway) {
        const finalized = await (gateway as unknown as UpgradeFinalizer).finalizePaidUpgrade({
          paymentId: event.paymentId,
          orgId: customerOrgId,
          externalSubscriptionId: refSubId,
          newPrice: upgradePrice,
        });
        if (!finalized) {
          return await markFailed(`UPGRADE_PAYMENT_NOT_PAID:${event.paymentId}`);
        }
      }

      event.subscriptionId = event.subscriptionId ?? refSubId;
    }

    if (!event.subscriptionId) {
      await repo.completeBillingEvent(providerId, event.externalEventId);
      return { outcome: "processed" };
    }

    const sub = await gateway.fetchSubscription(event.subscriptionId);
    if (!sub) {
      return await markFailed(`SUBSCRIPTION_NOT_FOUND:${event.subscriptionId}`);
    }

    const resolvedPlan = await resolveCatalogIdentifiers(repo, providerId, sub, event.externalReference);
    if (!resolvedPlan) {
      return await markFailed(
        `UNKNOWN_PLAN_OR_PRICE:sub=${sub.externalId},price=${sub.externalPriceId ?? "null"}`
      );
    }

    const orgId = await repo.findOrgByCustomer(providerId, sub.externalCustomerId);
    if (!orgId) {
      return await markFailed(`ORG_NOT_FOUND_FOR_CUSTOMER:${sub.externalCustomerId}`);
    }

    const refOrgId = extractOrgIdFromExternalReference(event.externalReference);
    if (refOrgId && refOrgId.toLowerCase() !== orgId.toLowerCase()) {
      console.error(
        `[SECURITY][webhook:${providerId}] EXTERNAL_REFERENCE_ORG_MISMATCH event=${event.externalEventId} customerOrg=${orgId} refOrg=${refOrgId}`
      );
      await supabase
        .from("domain_outbox")
        .upsert(
          {
            event_type: "billing.security_alert",
            dedupe_key: `billing.org_mismatch:${providerId}:${event.externalEventId}`,
            payload: {
              provider: providerId,
              externalEventId: event.externalEventId,
              customerOrgId: orgId,
              externalReferenceOrgId: refOrgId,
              subscriptionId: sub.externalId,
            },
          },
          { onConflict: "dedupe_key", ignoreDuplicates: true }
        )
        .then(undefined, () => undefined);
      return await markFailed("EXTERNAL_REFERENCE_ORG_MISMATCH", true);
    }

    const outbox: DomainOutboxInput[] = [];
    if (event.isActivation && (sub.status === "active" || sub.status === "trialing")) {
      outbox.push({
        event_type: "subscription.activated",
        dedupe_key: `subscription.activated:${providerId}:${sub.externalId}`,
        payload: {
          orgId,
          provider: providerId,
          plan: resolvedPlan.planId,
          externalSubscriptionId: sub.externalId,
        },
      });
    }

    await repo.applySubscriptionSnapshot(
      orgId,
      providerId,
      {
        ...sub,
        planId: resolvedPlan.planId,
        planPriceId: resolvedPlan.planPriceId,
        ...(resolvedPlan.scheduledPlanPriceId !== undefined
          ? { scheduledPlanPriceId: resolvedPlan.scheduledPlanPriceId }
          : {}),
      },
      outbox
    );

    await repo.completeBillingEvent(providerId, event.externalEventId);
    return { outcome: "processed" };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unhandled webhook processing error";
    const isPermanent =
      message.includes("SUBSCRIPTION_ORG_MISMATCH") ||
      message.includes("EXTERNAL_REFERENCE_ORG_MISMATCH");
    return await markFailed(message, isPermanent);
  }
}

/**
 * Shared resilient webhook pipeline (`BIL-WH-01`):
 *  - Signature/token invalid -> 401
 *  - DB claim failure -> 500
 *  - Duplicate/in-flight claim -> 200 duplicate
 *  - Post-claim processing -> ALWAYS HTTP 200 (`{ received: true }`); failures are
 *    persisted in `billing_events.status = 'failed'` for exponential retry by cron.
 */
export async function handleBillingWebhook(
  providerId: BillingProviderId,
  request: Request,
  deps: {
    gateway?: PaymentGateway;
    supabase?: SupabaseClient;
    repo?: BillingRepository;
    skipInlineOutboxDispatch?: boolean;
  } = {}
): Promise<NextResponse> {
  const gateway = deps.gateway ?? getPaymentGateway(providerId);
  const supabase = deps.supabase ?? supabaseAdminClient;
  const repo = deps.repo ?? new BillingRepository(supabase);

  let event: NormalizedEvent;
  try {
    const rawBody = await request.text();
    event = await gateway.verifyWebhook(rawBody, request.headers);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 401;
    return NextResponse.json({ error: "Invalid webhook" }, { status });
  }

  let attempts: number | null;
  try {
    attempts = await repo.claimBillingEvent(
      providerId,
      event.externalEventId,
      event.type,
      toStoredEnvelope(event)
    );
  } catch (err) {
    console.error(`[webhook:${providerId}] claim_billing_event failed`, err);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }

  if (attempts === null) {
    return NextResponse.json({ received: true, duplicate: true }, { status: 200 });
  }

  const result = await processClaimedBillingEvent({
    providerId,
    gateway,
    repo,
    supabase,
    event,
    attempts,
  });

  if (result.outcome === "processed" && !deps.skipInlineOutboxDispatch) {
    await dispatchOutboxBatch({ limit: 5 }, { repo, supabase }).catch((err) =>
      console.error("[webhook] inline outbox dispatch failed", err)
    );
  }

  return NextResponse.json({ received: true }, { status: 200 });
}

export async function retryFailedBillingEvents(
  options: { limit?: number } = {},
  deps: {
    supabase?: SupabaseClient;
    repo?: BillingRepository;
    gatewayResolver?: (providerId: BillingProviderId) => PaymentGateway;
  } = {}
): Promise<{ claimed: number; processed: number; failed: number; deadLettered: number }> {
  const supabase = deps.supabase ?? supabaseAdminClient;
  const repo = deps.repo ?? new BillingRepository(supabase);
  const resolveGateway = deps.gatewayResolver ?? ((id) => getPaymentGateway(id));

  const claimedRows = await repo.claimRetryableBillingEvents(
    options.limit ?? 25,
    MAX_WEBHOOK_ATTEMPTS
  );

  let processed = 0;
  let failed = 0;
  let deadLettered = 0;

  for (const row of claimedRows) {
    const gateway = resolveGateway(row.provider);
    const envelope = row.payload ?? {};
    const event: NormalizedEvent = {
      externalEventId: row.external_event_id,
      type: row.type,
      subscriptionId: typeof envelope.subscriptionId === "string" ? envelope.subscriptionId : null,
      customerId: typeof envelope.customerId === "string" ? envelope.customerId : null,
      externalReference:
        typeof envelope.externalReference === "string" ? envelope.externalReference : null,
      isActivation: Boolean(envelope.isActivation),
      paymentId: typeof envelope.paymentId === "string" ? envelope.paymentId : null,
      rawPayload:
        typeof envelope.rawPayload === "object" && envelope.rawPayload !== null
          ? (envelope.rawPayload as Record<string, unknown>)
          : envelope,
    };

    const res = await processClaimedBillingEvent({
      providerId: row.provider,
      gateway,
      repo,
      supabase,
      event,
      attempts: row.attempts,
    });

    if (res.outcome === "processed") processed += 1;
    else if (res.outcome === "dead_letter") deadLettered += 1;
    else failed += 1;
  }

  return {
    claimed: claimedRows.length,
    processed,
    failed,
    deadLettered,
  };
}
