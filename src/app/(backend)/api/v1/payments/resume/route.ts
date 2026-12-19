import { NextResponse } from "next/server";

import { getPaymentGateway } from "@/libs/server/billing";
import { formatDateSaoPaulo } from "@/libs/server/billing/asaas";
import { requireContext } from "@/libs/server/context";
import { errorResponse, HttpError } from "@/libs/server/http";
import { enforceRateLimit, limits } from "@/libs/server/rateLimit";
import { supabaseAdminClient } from "@/libs/supabase/admin";
import BillingRepository from "@/services/billing";

/**
 * Reverses a scheduled period-end cancellation (`BIL-GW-02.2`):
 *  - Stripe: unsets `cancel_at_period_end` on the existing subscription.
 *  - Asaas: creates a replacement subscription with `nextDueDate = current_period_end` in America/Sao_Paulo (no double charge).
 */
export async function POST() {
  try {
    const { user, org } = await requireContext(["owner", "admin"]);
    await enforceRateLimit([limits.billingUser(user.id)], { mode: "fail-closed" });

    const repo = new BillingRepository(supabaseAdminClient);
    const sub = await repo.getLatestSubscription(org.id);

    const periodValid =
      sub?.status === "active" &&
      sub.cancel_at_period_end === true &&
      (!sub.current_period_end || Date.parse(sub.current_period_end) > Date.now());

    if (!sub || !periodValid) {
      throw new HttpError(409, "No active subscription scheduled for cancellation to resume.");
    }

    const gateway = getPaymentGateway(sub.provider);

    if (gateway.resumeSubscription) {
      await gateway.resumeSubscription(sub.external_subscription_id);

      const updated = await gateway.fetchSubscription(sub.external_subscription_id);
      if (updated) {
        await repo.applySubscriptionSnapshot(org.id, sub.provider, {
          ...updated,
          planId: updated.planId ?? sub.plan,
          planPriceId: updated.planPriceId ?? sub.plan_price_id ?? null,
        });
      }

      return NextResponse.json({ resumed: true, kind: "in_place" }, { status: 200 });
    }

    if (sub.provider === "asaas" && sub.current_period_end) {
      if (!sub.plan_price_id) {
        throw new HttpError(409, "Current subscription has no catalog price to resume.");
      }

      const price = await repo.getCatalogPriceById(sub.plan_price_id, { activeOnly: false });
      if (!price) {
        throw new HttpError(404, "Catalog price not found");
      }

      const billingProfile = await repo.getOrgBillingProfile(org.id);
      if (!billingProfile) {
        throw new HttpError(422, "Billing CPF/CNPJ is required before resuming.", "TAX_ID_REQUIRED");
      }

      let customerId = await repo.getCustomerId(org.id, "asaas");
      if (!customerId) {
        customerId = await gateway.ensureCustomer({
          orgId: org.id,
          name: org.name,
          email: user.email,
          taxId: billingProfile.tax_id,
        });
        customerId = await repo.saveCustomerId(org.id, "asaas", customerId);
      }

      const baseUrl = process.env.NEXT_PUBLIC_PROJECT_URL ?? "http://localhost:3000";
      const nextDueDate = formatDateSaoPaulo(new Date(sub.current_period_end));

      const result = await gateway.startSubscription({
        orgId: org.id,
        customerId,
        price,
        successUrl: `${baseUrl}/payments?status=success`,
        cancelUrl: `${baseUrl}/payments?status=cancel`,
        overrideNextDueDate: nextDueDate,
      });

      if (result.kind === "pending_invoice") {
        await repo.registerPendingSubscription({
          orgId: org.id,
          provider: "asaas",
          externalSubscriptionId: result.externalSubscriptionId,
          plan: price.planId,
          planPriceId: price.id,
          externalPriceId: price.externalPriceId,
          pendingInvoiceUrl: result.invoiceUrl,
        });

        return NextResponse.json(
          {
            resumed: true,
            kind: "pending_invoice",
            url: result.invoiceUrl,
            invoiceUrl: result.invoiceUrl,
            nextDueDate,
          },
          { status: 200 }
        );
      }
    }

    throw new HttpError(501, "Subscription resumption not supported for this provider");
  } catch (error) {
    return errorResponse(error, "resume");
  }
}
