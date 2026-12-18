import { NextRequest, NextResponse } from "next/server";

import { getPaymentGateway, PaymentMethod } from "@/libs/server/billing";
import { requireContext } from "@/libs/server/context";
import { errorResponse, HttpError, readJson, requireString } from "@/libs/server/http";
import { enforceRateLimit, limits } from "@/libs/server/rateLimit";
import { supabaseAdminClient } from "@/libs/supabase/admin";
import BillingRepository from "@/services/billing";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_PAYMENT_METHODS: readonly PaymentMethod[] = ["card", "pix", "boleto"];

/**
 * Body: { planPriceId, paymentMethod? } (`priceId` accepted as alias for `planPriceId`).
 * Org, plan, customer, active-subscription lock, and redirect URLs are all resolved server-side.
 */
export async function POST(request: NextRequest) {
  try {
    const { user, org } = await requireContext(["owner", "admin"]);
    await enforceRateLimit([limits.billingUser(user.id)], { mode: "fail-closed" });

    const body = await readJson<{
      planPriceId?: unknown;
      priceId?: unknown;
      paymentMethod?: unknown;
    }>(request);

    const planPriceId = requireString(body.planPriceId ?? body.priceId, "planPriceId", 128);
    if (!UUID_REGEX.test(planPriceId)) {
      throw new HttpError(400, "planPriceId must be a valid UUID");
    }

    const gateway = getPaymentGateway();

    let paymentMethod: PaymentMethod | undefined;
    if (body.paymentMethod !== undefined && body.paymentMethod !== null) {
      if (
        typeof body.paymentMethod !== "string" ||
        !(VALID_PAYMENT_METHODS as readonly string[]).includes(body.paymentMethod)
      ) {
        throw new HttpError(400, "Invalid paymentMethod");
      }
      if (!gateway.capabilities.supportedMethods.includes(body.paymentMethod as PaymentMethod)) {
        throw new HttpError(400, `Payment method ${body.paymentMethod} not supported by ${gateway.id}`);
      }
      paymentMethod = body.paymentMethod as PaymentMethod;
    }

    const repo = new BillingRepository(supabaseAdminClient);
    const price = await repo.getCatalogPriceById(planPriceId, { activeOnly: true });
    if (!price || price.provider !== gateway.id) {
      throw new HttpError(400, "Invalid or inactive planPriceId");
    }

    const attempt = await repo.beginCheckoutAttempt(org.id, gateway.id, price.id);
    if (attempt.status === "already_subscribed") {
      throw new HttpError(409, "Organization already has an active subscription.");
    }
    if (attempt.status === "checkout_in_progress" || !attempt.attempt_id) {
      throw new HttpError(409, "A checkout attempt is already in progress for this organization.");
    }

    const attemptId = attempt.attempt_id;

    try {
      let customerId = await repo.getCustomerId(org.id, gateway.id);
      if (!customerId) {
        const created = await gateway.ensureCustomer({
          orgId: org.id,
          name: org.name,
          email: user.email,
        });
        customerId = await repo.saveCustomerId(org.id, gateway.id, created);
      }

      const baseUrl = process.env.NEXT_PUBLIC_PROJECT_URL;
      if (!baseUrl) throw new Error("Missing NEXT_PUBLIC_PROJECT_URL");

      const result = await gateway.startSubscription({
        orgId: org.id,
        customerId,
        price,
        paymentMethod,
        successUrl: `${baseUrl}/payments?status=success`,
        cancelUrl: `${baseUrl}/payments?status=cancel`,
        previousExternalRef: attempt.previous_external_ref,
        trialEndsAt: org.trialEndsAt,
      });

      if (result.kind === "redirect") {
        await repo.completeCheckoutAttempt(attemptId, result.externalRef);
        return NextResponse.json({ kind: "redirect", url: result.url }, { status: 200 });
      }

      await repo.registerPendingSubscription({
        orgId: org.id,
        provider: gateway.id,
        externalSubscriptionId: result.externalSubscriptionId,
        plan: price.planId,
        planPriceId: price.id,
        externalPriceId: price.externalPriceId,
        pendingInvoiceUrl: result.invoiceUrl,
      });
      await repo.completeCheckoutAttempt(attemptId, result.externalSubscriptionId);

      return NextResponse.json(
        {
          kind: "pending_invoice",
          url: result.invoiceUrl,
          invoiceUrl: result.invoiceUrl,
          subscriptionId: result.externalSubscriptionId,
        },
        { status: 200 }
      );
    } catch (err) {
      await repo.failCheckoutAttempt(attemptId).catch(() => undefined);
      throw err;
    }
  } catch (error) {
    return errorResponse(error, "checkout");
  }
}
