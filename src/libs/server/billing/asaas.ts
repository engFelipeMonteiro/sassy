import crypto from "node:crypto";

import { HttpError } from "@/libs/server/http";
import type BillingRepository from "@/services/billing";
import { normalizeTaxId } from "@/utils/taxId";

import {
  CatalogPrice,
  ChangePlanResult,
  GatewayCapabilities,
  NormalizedEvent,
  NormalizedSubscription,
  PaymentGateway,
  PaymentMethod,
  StartSubscriptionInput,
  StartSubscriptionResult,
  SubscriptionStatus,
} from "./types";

const ASAAS_BASE_URLS = {
  sandbox: "https://api-sandbox.asaas.com/v3",
  production: "https://api.asaas.com/v3",
} as const;

const PAID_PAYMENT_STATUSES = new Set(["CONFIRMED", "RECEIVED", "RECEIVED_IN_CASH"]);
const DISPUTE_PAYMENT_STATUSES = new Set([
  "REFUNDED",
  "REFUND_REQUESTED",
  "REFUND_IN_PROGRESS",
  "CHARGEBACK_REQUESTED",
  "CHARGEBACK_DISPUTE",
  "AWAITING_CHARGEBACK_REVERSAL",
]);
const PENDING_PAYMENT_STATUSES = new Set(["PENDING", "AWAITING_RISK_ANALYSIS"]);

const MIN_UPGRADE_CHARGE_MINOR = 500; // R$ 5,00 operational minimum in Asaas
const DEFAULT_TIMEOUT_MS = 10_000;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class AsaasApiError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly body?: unknown
  ) {
    super(message);
    this.name = "AsaasApiError";
  }
}

type AsaasCustomer = {
  id: string;
  name: string;
  email?: string | null;
  cpfCnpj?: string | null;
  externalReference?: string | null;
  deleted?: boolean;
};

type AsaasSubscription = {
  id: string;
  customer: string;
  value: number;
  nextDueDate: string;
  cycle: "MONTHLY" | "YEARLY" | string;
  description?: string | null;
  billingType?: string;
  deleted?: boolean;
  status: "ACTIVE" | "INACTIVE" | "EXPIRED" | string;
  externalReference?: string | null;
};

export type AsaasPayment = {
  id: string;
  customer: string;
  subscription?: string | null;
  dueDate: string;
  paymentDate?: string | null;
  confirmedDate?: string | null;
  value: number;
  status: string;
  description?: string | null;
  externalReference?: string | null;
  invoiceUrl?: string | null;
  deleted?: boolean;
};

export type AsaasWebhookConfig = {
  id: string;
  name?: string;
  url?: string;
  enabled: boolean;
  interrupted: boolean;
};

function toMajorAmount(amountMinor: number): number {
  return Number((amountMinor / 100).toFixed(2));
}

function toAsaasCycle(interval: "month" | "year"): "MONTHLY" | "YEARLY" {
  return interval === "year" ? "YEARLY" : "MONTHLY";
}

function toAsaasBillingType(method?: PaymentMethod): string {
  switch (method) {
    case "card":
      return "CREDIT_CARD";
    case "pix":
      return "PIX";
    case "boleto":
      return "BOLETO";
    default:
      return "UNDEFINED";
  }
}

function isLocalhostUrl(urlStr: string): boolean {
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".local");
  } catch {
    return false;
  }
}

/** Formats a Date as `YYYY-MM-DD` in `America/Sao_Paulo`. */
export function formatDateSaoPaulo(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

/**
 * Computes `[periodStart, periodEnd]` from a `YYYY-MM-DD` `dueDate` in `America/Sao_Paulo`,
 * ending at `23:59:59.999-03:00`, converted to ISO UTC strings (`BIL-GW-03.2`).
 */
export function computeAsaasPaymentPeriod(
  dueDate: string,
  cycle: string
): { start: string; end: string } | null {
  const match = dueDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  const startIso = new Date(`${match[1]}-${match[2]}-${match[3]}T00:00:00.000-03:00`).toISOString();

  let targetYear = year;
  let targetMonthIndex = month - 1;
  if (cycle === "YEARLY") {
    targetYear += 1;
  } else {
    targetMonthIndex += 1;
    if (targetMonthIndex > 11) {
      targetYear += Math.floor(targetMonthIndex / 12);
      targetMonthIndex %= 12;
    }
  }

  const daysInTargetMonth = new Date(Date.UTC(targetYear, targetMonthIndex + 1, 0)).getUTCDate();
  const clampedDay = Math.min(day, daysInTargetMonth);
  const pad = (n: number) => String(n).padStart(2, "0");

  const endIso = new Date(
    `${targetYear}-${pad(targetMonthIndex + 1)}-${pad(clampedDay)}T23:59:59.999-03:00`
  ).toISOString();

  return { start: startIso, end: endIso };
}

function addOneDayDateString(dateStr: string): string {
  const base = new Date(`${dateStr}T12:00:00.000Z`);
  base.setUTCDate(base.getUTCDate() + 1);
  return base.toISOString().slice(0, 10);
}

function extractPlanPriceIdFromRef(ref: string | null | undefined): string | null {
  if (!ref) return null;
  const parts = ref.trim().split(":");
  if (parts[0] === "upgrade" && parts[3] && UUID_REGEX.test(parts[3])) return parts[3];
  if (parts.length >= 2 && parts[1] && UUID_REGEX.test(parts[1])) return parts[1];
  return null;
}

function timingSafeEqualsSha256(a: string, b: string): boolean {
  const d1 = crypto.createHash("sha256").update(a, "utf8").digest();
  const d2 = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(d1, d2);
}

export type AsaasGatewayOptions = {
  apiKey?: string;
  webhookToken?: string;
  environment?: "sandbox" | "production";
  accountId?: string | null;
  fetchFn?: typeof fetch;
  repo?: BillingRepository;
  timeoutMs?: number;
  retryBaseDelayMs?: number;
  now?: () => number;
};

export class AsaasGateway implements PaymentGateway {
  readonly id = "asaas" as const;
  readonly capabilities: GatewayCapabilities = {
    hostedCheckout: false,
    hostedPortal: false,
    inAppCancel: true,
    inAppPlanChange: true,
    invoiceLink: true,
    requiresTaxId: true,
    supportedMethods: ["card", "pix", "boleto"],
  };

  private readonly apiKey: string;
  private readonly webhookToken: string | undefined;
  private readonly baseUrl: string;
  private readonly accountId: string | null;
  private readonly fetchFn: typeof fetch;
  private readonly injectedRepo?: BillingRepository;
  private readonly timeoutMs: number;
  private readonly retryBaseDelayMs: number;
  private readonly nowFn: () => number;

  constructor(options: AsaasGatewayOptions = {}) {
    const apiKey = options.apiKey ?? process.env.ASAAS_API_KEY;
    if (!apiKey) {
      throw new Error("Missing ASAAS_API_KEY");
    }
    this.apiKey = apiKey;
    this.webhookToken = options.webhookToken ?? process.env.ASAAS_WEBHOOK_TOKEN;

    const envName =
      options.environment ??
      (process.env.ASAAS_ENVIRONMENT === "production" ? "production" : "sandbox");
    this.baseUrl = ASAAS_BASE_URLS[envName];
    this.accountId = options.accountId ?? (process.env.ASAAS_ACCOUNT_ID || null);
    this.fetchFn = options.fetchFn ?? fetch;
    this.injectedRepo = options.repo;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 250;
    this.nowFn = options.now ?? (() => Date.now());
  }

  private async getRepo(): Promise<BillingRepository> {
    if (this.injectedRepo) return this.injectedRepo;
    const [{ supabaseAdminClient }, { default: BillingRepositoryCls }] = await Promise.all([
      import("@/libs/supabase/admin"),
      import("@/services/billing"),
    ]);
    return new BillingRepositoryCls(supabaseAdminClient);
  }

  private async request<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    body?: Record<string, unknown>
  ): Promise<T> {
    const maxAttempts = method === "GET" ? 3 : 1;
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      try {
        const headers: Record<string, string> = {
          access_token: this.apiKey,
          "User-Agent": "Sassy-SaaS/2.1",
          Accept: "application/json",
        };
        if (body !== undefined) {
          headers["Content-Type"] = "application/json";
        }

        const response = await this.fetchFn(`${this.baseUrl}${path}`, {
          method,
          headers,
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: controller.signal,
        });

        const text = await response.text();
        let parsed: unknown = null;
        if (text) {
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = text;
          }
        }

        if (response.status === 429 && attempt < maxAttempts) {
          const retryAfter = Number(response.headers.get("retry-after"));
          const delayMs =
            Number.isFinite(retryAfter) && retryAfter > 0
              ? retryAfter * 1000
              : this.retryBaseDelayMs * Math.pow(2, attempt - 1);
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          continue;
        }

        if (!response.ok) {
          const errMsg =
            typeof parsed === "object" &&
            parsed !== null &&
            Array.isArray((parsed as { errors?: { description?: string }[] }).errors)
              ? (parsed as { errors: { description?: string }[] }).errors
                  .map((e) => e.description)
                  .filter(Boolean)
                  .join("; ") || `Asaas HTTP ${response.status}`
              : `Asaas HTTP ${response.status}`;
          throw new AsaasApiError(response.status, errMsg, parsed);
        }

        return parsed as T;
      } catch (err) {
        lastError = err;
        if (err instanceof AsaasApiError && err.statusCode !== 429) {
          throw err;
        }
        if (attempt >= maxAttempts) {
          throw err;
        }
      } finally {
        clearTimeout(timer);
      }
    }

    throw lastError;
  }

  private async fetchPaymentsForSubscription(externalId: string): Promise<AsaasPayment[]> {
    try {
      const res = await this.request<{ data?: AsaasPayment[] }>(
        "GET",
        `/subscriptions/${encodeURIComponent(externalId)}/payments?limit=100`
      );
      return res.data ?? [];
    } catch (err) {
      if (err instanceof AsaasApiError && err.statusCode === 404) {
        try {
          const fallback = await this.request<{ data?: AsaasPayment[] }>(
            "GET",
            `/payments?subscription=${encodeURIComponent(externalId)}&limit=100`
          );
          return fallback.data ?? [];
        } catch (fallbackErr) {
          if (fallbackErr instanceof AsaasApiError && fallbackErr.statusCode === 404) {
            return [];
          }
          throw fallbackErr;
        }
      }
      throw err;
    }
  }

  async ensureCustomer({
    orgId,
    name,
    email,
    taxId,
  }: {
    orgId: string;
    name: string;
    email?: string;
    taxId?: string | null;
  }): Promise<string> {
    const normalized = taxId ? normalizeTaxId(taxId) : null;
    if (!normalized) {
      throw new HttpError(422, "TAX_ID_REQUIRED");
    }

    const existingList = await this.request<{ data?: AsaasCustomer[] }>(
      "GET",
      `/customers?externalReference=${encodeURIComponent(orgId)}`
    );
    const existing = existingList.data?.find((c) => !c.deleted);
    if (existing) {
      if (existing.cpfCnpj !== normalized.taxId) {
        await this.request("PUT", `/customers/${encodeURIComponent(existing.id)}`, {
          name,
          email,
          cpfCnpj: normalized.taxId,
        });
      }
      return existing.id;
    }

    const created = await this.request<AsaasCustomer>("POST", "/customers", {
      name,
      cpfCnpj: normalized.taxId,
      email,
      externalReference: orgId,
      notificationDisabled: true,
    });
    return created.id;
  }

  async updateCustomerTaxId(customerId: string, taxId: string): Promise<void> {
    const normalized = normalizeTaxId(taxId);
    if (!normalized) {
      throw new HttpError(400, "Invalid CPF or CNPJ");
    }
    await this.request("PUT", `/customers/${encodeURIComponent(customerId)}`, {
      cpfCnpj: normalized.taxId,
    });
  }

  async startSubscription({
    orgId,
    customerId,
    price,
    paymentMethod,
    successUrl,
    previousExternalRef,
    trialEndsAt,
    overrideNextDueDate,
  }: StartSubscriptionInput): Promise<StartSubscriptionResult> {
    if (previousExternalRef && previousExternalRef.startsWith("sub_")) {
      const prevSub = await this.fetchSubscription(previousExternalRef);
      if (prevSub && ["active", "trialing", "past_due"].includes(prevSub.status)) {
        throw new HttpError(409, "Previous subscription already has a confirmed payment.");
      }
      if (prevSub && prevSub.status === "incomplete") {
        await this.request(
          "DELETE",
          `/subscriptions/${encodeURIComponent(previousExternalRef)}`
        ).catch((err) => {
          if (!(err instanceof AsaasApiError && err.statusCode === 404)) throw err;
        });
      }
    }

    const todaySp = formatDateSaoPaulo(new Date(this.nowFn()));
    let nextDueDate = todaySp;
    if (overrideNextDueDate) {
      nextDueDate = overrideNextDueDate;
    } else if (trialEndsAt) {
      const trialSp = formatDateSaoPaulo(new Date(trialEndsAt));
      if (trialSp > todaySp) {
        nextDueDate = trialSp;
      }
    }

    const payload: Record<string, unknown> = {
      customer: customerId,
      billingType: toAsaasBillingType(paymentMethod),
      value: toMajorAmount(price.amountMinor),
      nextDueDate,
      cycle: toAsaasCycle(price.interval),
      description: `Plano ${price.planName}`,
      externalReference: `${orgId}:${price.id}`,
    };

    if (!isLocalhostUrl(successUrl)) {
      payload.callback = {
        successUrl,
        autoRedirect: true,
      };
    }

    const createdSub = await this.request<AsaasSubscription>("POST", "/subscriptions", payload);
    const payments = await this.fetchPaymentsForSubscription(createdSub.id);
    const firstInvoice = payments.find((p) => !p.deleted && p.invoiceUrl);

    if (!firstInvoice?.invoiceUrl) {
      throw new Error("Asaas did not generate an invoice URL for the new subscription");
    }

    return {
      kind: "pending_invoice",
      externalSubscriptionId: createdSub.id,
      invoiceUrl: firstInvoice.invoiceUrl,
    };
  }

  async cancelSubscription(externalId: string): Promise<void> {
    const payments = await this.fetchPaymentsForSubscription(externalId);
    const hasOverdueDebt = payments.some((p) => !p.deleted && p.status === "OVERDUE");

    if (!hasOverdueDebt) {
      await this.request("DELETE", `/subscriptions/${encodeURIComponent(externalId)}`);
      return;
    }

    const repo = await this.getRepo();
    await repo.updateSubscriptionFields("asaas", externalId, {
      inactivation_reason: "user_cancel",
    });
    await this.request("PUT", `/subscriptions/${encodeURIComponent(externalId)}`, {
      status: "INACTIVE",
    });
  }

  async inactivateForDunning(externalId: string): Promise<void> {
    const repo = await this.getRepo();
    await repo.updateSubscriptionFields("asaas", externalId, {
      inactivation_reason: "dunning",
    });
    await this.request("PUT", `/subscriptions/${encodeURIComponent(externalId)}`, {
      status: "INACTIVE",
    });
  }

  async deleteIncompleteSubscription(externalId: string): Promise<void> {
    await this.request("DELETE", `/subscriptions/${encodeURIComponent(externalId)}`).catch(
      (err) => {
        if (!(err instanceof AsaasApiError && err.statusCode === 404)) throw err;
      }
    );
  }

  async changePlan(
    externalId: string,
    newPrice: CatalogPrice,
    orgId: string
  ): Promise<ChangePlanResult> {
    const repo = await this.getRepo();
    const [remoteSub, payments, localSub] = await Promise.all([
      this.request<AsaasSubscription>("GET", `/subscriptions/${encodeURIComponent(externalId)}`),
      this.fetchPaymentsForSubscription(externalId),
      repo.findSubscriptionByExternalId("asaas", externalId),
    ]);

    if (localSub?.pending_upgrade_payment_id) {
      await this.request(
        "DELETE",
        `/payments/${encodeURIComponent(localSub.pending_upgrade_payment_id)}`
      ).catch((err) => {
        if (!(err instanceof AsaasApiError && (err.statusCode === 404 || err.statusCode === 400))) {
          throw err;
        }
      });
    }

    const todaySp = formatDateSaoPaulo(new Date(this.nowFn()));
    const activePending = payments.filter((p) => !p.deleted && p.status === "PENDING");
    const hasFuturePendingOnly =
      activePending.length > 0 && activePending.every((p) => p.dueDate > todaySp);

    const currentPrice = localSub?.plan_price_id
      ? await repo.getCatalogPriceById(localSub.plan_price_id, { activeOnly: false })
      : null;

    const nowMs = this.nowFn();
    const periodStartMs = localSub?.current_period_start ? Date.parse(localSub.current_period_start) : 0;
    const periodEndMs = localSub?.current_period_end ? Date.parse(localSub.current_period_end) : 0;
    const hasValidActivePeriod =
      localSub?.status === "active" && periodEndMs > nowMs && periodEndMs > periodStartMs;

    const isUpgrade = Boolean(currentPrice && newPrice.amountMinor > currentPrice.amountMinor);
    const isDowngrade = Boolean(currentPrice && newPrice.amountMinor < currentPrice.amountMinor);

    if (isDowngrade) {
      await this.request("PUT", `/subscriptions/${encodeURIComponent(externalId)}`, {
        value: toMajorAmount(newPrice.amountMinor),
        cycle: toAsaasCycle(newPrice.interval),
        description: `Plano ${newPrice.planName}`,
        updatePendingPayments: hasFuturePendingOnly,
        externalReference: `${orgId}:${newPrice.id}`,
      });

      await repo.updateSubscriptionFields("asaas", externalId, {
        scheduled_plan_price_id: newPrice.id,
        pending_upgrade_payment_id: null,
        pending_upgrade_price_id: null,
      });

      return { status: "scheduled", invoiceUrl: null };
    }

    if (isUpgrade && hasValidActivePeriod && currentPrice) {
      const remainingRatio = Math.min(1, Math.max(0, (periodEndMs - nowMs) / (periodEndMs - periodStartMs)));
      const proratedMinor = Math.round((newPrice.amountMinor - currentPrice.amountMinor) * remainingRatio);

      if (proratedMinor >= MIN_UPGRADE_CHARGE_MINOR) {
        const upgradePayment = await this.request<AsaasPayment>("POST", "/payments", {
          customer: remoteSub.customer,
          billingType: "UNDEFINED",
          value: toMajorAmount(proratedMinor),
          dueDate: todaySp,
          description: `Upgrade para ${newPrice.planName} (pró-rata)`,
          externalReference: `upgrade:${orgId}:${externalId}:${newPrice.id}`,
        });

        await repo.updateSubscriptionFields("asaas", externalId, {
          pending_upgrade_payment_id: upgradePayment.id,
          pending_upgrade_price_id: newPrice.id,
          pending_invoice_url: upgradePayment.invoiceUrl ?? null,
        });

        return {
          status: "pending_upgrade_payment",
          invoiceUrl: upgradePayment.invoiceUrl ?? null,
        };
      }
    }

    // Incomplete, equal price, or prorated upgrade diff < R$ 5,00 (waived): apply immediately.
    await this.request("PUT", `/subscriptions/${encodeURIComponent(externalId)}`, {
      value: toMajorAmount(newPrice.amountMinor),
      cycle: toAsaasCycle(newPrice.interval),
      description: `Plano ${newPrice.planName}`,
      updatePendingPayments: true,
      externalReference: `${orgId}:${newPrice.id}`,
    });

    await repo.updateSubscriptionFields("asaas", externalId, {
      plan: newPrice.planId,
      plan_price_id: newPrice.id,
      scheduled_plan_price_id: null,
      pending_upgrade_payment_id: null,
      pending_upgrade_price_id: null,
    });

    return { status: "applied", invoiceUrl: null };
  }

  /**
   * Called by the webhook pipeline when a prorated upgrade payment (`upgrade:<orgId>:<subId>:<priceId>`)
   * receives `PAYMENT_CONFIRMED` / `PAYMENT_RECEIVED` (Decision 1A).
   */
  async finalizePaidUpgrade(input: {
    paymentId: string;
    orgId: string;
    externalSubscriptionId: string;
    newPrice: CatalogPrice;
  }): Promise<boolean> {
    const payment = await this.request<AsaasPayment>(
      "GET",
      `/payments/${encodeURIComponent(input.paymentId)}`
    );
    if (!PAID_PAYMENT_STATUSES.has(payment.status)) {
      return false;
    }

    const expectedPrefix = `upgrade:${input.orgId}:${input.externalSubscriptionId}:${input.newPrice.id}`;
    if (payment.externalReference && payment.externalReference !== expectedPrefix) {
      throw new Error("EXTERNAL_REFERENCE_ORG_MISMATCH");
    }

    await this.request("PUT", `/subscriptions/${encodeURIComponent(input.externalSubscriptionId)}`, {
      value: toMajorAmount(input.newPrice.amountMinor),
      cycle: toAsaasCycle(input.newPrice.interval),
      description: `Plano ${input.newPrice.planName}`,
      updatePendingPayments: true,
      externalReference: `${input.orgId}:${input.newPrice.id}`,
    });

    const repo = await this.getRepo();
    await repo.updateSubscriptionFields("asaas", input.externalSubscriptionId, {
      plan: input.newPrice.planId,
      plan_price_id: input.newPrice.id,
      scheduled_plan_price_id: null,
      pending_upgrade_payment_id: null,
      pending_upgrade_price_id: null,
      pending_invoice_url: null,
    });

    return true;
  }

  async verifyWebhook(rawBody: string, headers: Headers): Promise<NormalizedEvent> {
    const providedToken = headers.get("asaas-access-token");
    if (!providedToken || !this.webhookToken) {
      throw new HttpError(401, "Missing Asaas webhook token");
    }
    if (!timingSafeEqualsSha256(providedToken, this.webhookToken)) {
      throw new HttpError(401, "Invalid Asaas webhook token");
    }

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      throw new HttpError(400, "Invalid JSON payload");
    }

    const account = payload.account as { id?: string | null } | undefined;
    if (this.accountId && account?.id !== this.accountId) {
      throw new HttpError(401, "Asaas account ID mismatch");
    }

    const externalEventId = typeof payload.id === "string" ? payload.id : "";
    const type = typeof payload.event === "string" ? payload.event : "";
    if (!externalEventId || !type) {
      throw new HttpError(400, "Malformed Asaas webhook envelope");
    }

    const payment = payload.payment as AsaasPayment | undefined;
    const subscription = payload.subscription as AsaasSubscription | undefined;

    let subscriptionId = payment?.subscription ?? subscription?.id ?? null;
    const customerId = payment?.customer ?? subscription?.customer ?? null;
    const externalReference = payment?.externalReference ?? subscription?.externalReference ?? null;
    const paymentId = payment?.id ?? null;

    if (!subscriptionId && externalReference?.startsWith("upgrade:")) {
      const parts = externalReference.split(":");
      if (parts[2]) subscriptionId = parts[2];
    }

    // Never grant activation on SUBSCRIPTION_CREATED; wait for first payment confirmation/receipt.
    const isActivation =
      type === "PAYMENT_CONFIRMED" ||
      type === "PAYMENT_RECEIVED" ||
      type === "PAYMENT_RECEIVED_IN_CASH";

    return {
      externalEventId,
      type,
      subscriptionId,
      customerId,
      externalReference,
      isActivation,
      paymentId,
      rawPayload: payload,
    };
  }

  /**
   * 7-row ordered decision table for Asaas subscriptions (`BIL-GW-03.3`):
   * evaluate strictly in order 1 -> 7; the first match wins.
   */
  async fetchSubscription(externalId: string): Promise<NormalizedSubscription | null> {
    let sub: AsaasSubscription | null = null;
    let subNotFound = false;

    try {
      sub = await this.request<AsaasSubscription>(
        "GET",
        `/subscriptions/${encodeURIComponent(externalId)}`
      );
    } catch (err) {
      if (err instanceof AsaasApiError && err.statusCode === 404) {
        subNotFound = true;
      } else {
        throw err;
      }
    }

    const allPayments = await this.fetchPaymentsForSubscription(externalId);
    const payments = allPayments
      .filter((p) => !p.deleted)
      .sort((a, b) => b.dueDate.localeCompare(a.dueDate));

    if ((subNotFound || !sub) && payments.length === 0) {
      return null;
    }

    const repo = await this.getRepo();
    const localSub = await repo.findSubscriptionByExternalId("asaas", externalId);

    const cycle = sub?.cycle ?? "MONTHLY";
    const nowMs = this.nowFn();
    const todaySp = formatDateSaoPaulo(new Date(nowMs));

    const paidWithPeriods = payments
      .filter((p) => PAID_PAYMENT_STATUSES.has(p.status))
      .map((p) => ({ payment: p, period: computeAsaasPaymentPeriod(p.dueDate, cycle) }))
      .filter(
        (entry): entry is { payment: AsaasPayment; period: { start: string; end: string } } =>
          entry.period !== null
      );

    paidWithPeriods.sort(
      (a, b) => Date.parse(b.period.end) - Date.parse(a.period.end)
    );
    const latestPaid = paidWithPeriods[0] ?? null;
    const latestPaidPeriodEndMs = latestPaid ? Date.parse(latestPaid.period.end) : 0;
    const hasActivePaidPeriod = latestPaidPeriodEndMs > nowMs;

    const overdueAsc = payments
      .filter((p) => p.status === "OVERDUE")
      .sort((a, b) => a.dueDate.localeCompare(b.dueDate));
    const oldestOverdue = overdueAsc[0] ?? null;

    const latestDispute = payments.find((p) => DISPUTE_PAYMENT_STATUSES.has(p.status)) ?? null;
    const hasPaidAfterDispute = Boolean(
      latestDispute &&
        paidWithPeriods.some((entry) => entry.payment.dueDate > latestDispute.dueDate)
    );

    const nextPending =
      payments
        .filter((p) => PENDING_PAYMENT_STATUSES.has(p.status) && p.dueDate > todaySp)
        .sort((a, b) => a.dueDate.localeCompare(b.dueDate))[0] ?? null;

    const initialPending =
      payments.find((p) => PENDING_PAYMENT_STATUSES.has(p.status)) ?? null;

    const planPriceId =
      localSub?.plan_price_id ?? extractPlanPriceIdFromRef(sub?.externalReference);

    const externalCustomerId = sub?.customer ?? payments[0]?.customer ?? "";

    let status: SubscriptionStatus;
    let cancelAtPeriodEnd = false;
    let pendingInvoiceUrl: string | null = null;
    let inactivationReason: "dunning" | "user_cancel" | null | undefined = undefined;

    // Row 1: deleted / 404 with active paid period
    if ((subNotFound || sub?.deleted) && hasActivePaidPeriod) {
      status = "active";
      cancelAtPeriodEnd = true;
    }
    // Row 2: deleted / 404 / EXPIRED without active paid period
    else if (subNotFound || sub?.deleted || sub?.status === "EXPIRED") {
      status = "canceled";
      cancelAtPeriodEnd = false;
    }
    // Row 3: refund / chargeback without subsequent paid invoice
    else if (latestDispute && !hasPaidAfterDispute) {
      status = "canceled";
      cancelAtPeriodEnd = false;
    }
    // Row 4: INACTIVE (4a overdue -> paused; 4b dunning paid -> reactivate; 4c user_cancel)
    else if (sub?.status === "INACTIVE") {
      if (oldestOverdue) {
        status = "paused";
        pendingInvoiceUrl = oldestOverdue.invoiceUrl ?? null;
      } else if (localSub?.inactivation_reason === "dunning") {
        const nextDue =
          nextPending?.dueDate ??
          (latestPaid ? computeAsaasPaymentPeriod(latestPaid.payment.dueDate, cycle)?.end.slice(0, 10) : null) ??
          addOneDayDateString(todaySp);

        await this.request("PUT", `/subscriptions/${encodeURIComponent(externalId)}`, {
          status: "ACTIVE",
          nextDueDate: nextDue >= todaySp ? nextDue : todaySp,
        });

        status = "active";
        cancelAtPeriodEnd = false;
        inactivationReason = null;
      } else if (hasActivePaidPeriod) {
        status = "active";
        cancelAtPeriodEnd = true;
      } else {
        status = "canceled";
        cancelAtPeriodEnd = false;
      }
    }
    // Row 5: any OVERDUE invoice
    else if (oldestOverdue) {
      status = "past_due";
      pendingInvoiceUrl = oldestOverdue.invoiceUrl ?? null;
    }
    // Row 6: paid invoice covering current cycle (future pre-generated PENDING ignored)
    else if (hasActivePaidPeriod) {
      status = "active";
      cancelAtPeriodEnd = false;
      pendingInvoiceUrl =
        localSub?.pending_upgrade_payment_id && localSub.pending_invoice_url
          ? localSub.pending_invoice_url
          : nextPending?.invoiceUrl ?? null;
    }
    // Row 7: only PENDING / AWAITING_RISK_ANALYSIS
    else {
      status = "incomplete";
      cancelAtPeriodEnd = false;
      pendingInvoiceUrl = initialPending?.invoiceUrl ?? null;
    }

    return {
      externalId,
      externalCustomerId,
      externalPriceId: null,
      planId: localSub?.plan ?? null,
      planPriceId,
      status,
      currentPeriodStart: latestPaid?.period.start ?? null,
      currentPeriodEnd: latestPaid?.period.end ?? null,
      cancelAtPeriodEnd,
      pendingInvoiceUrl,
      ...(inactivationReason !== undefined ? { inactivationReason } : {}),
    };
  }

  async listWebhooks(): Promise<AsaasWebhookConfig[]> {
    const res = await this.request<{ data?: AsaasWebhookConfig[] }>("GET", "/webhooks");
    return res.data ?? [];
  }
}
