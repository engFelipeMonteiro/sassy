import type { SupabaseClient } from "@supabase/supabase-js";

import { supabaseAdminClient } from "@/libs/supabase/admin";

import { AsaasGateway, AsaasWebhookConfig } from "./asaas";

import { getPaymentGateway } from "./index";

export type AsaasWebhookHealth = {
  checked: boolean;
  webhookCount: number;
  interruptedCount: number;
  disabledCount: number;
  webhooks: { id: string; url?: string; enabled: boolean; interrupted: boolean }[];
};

/**
 * Monitors Asaas webhook queue health (`OPS-MON-01`):
 * Alerts critically via structured logs + `domain_outbox` whenever `interrupted === true` or `enabled === false`.
 */
export async function checkAsaasWebhookHealth(
  deps: {
    supabase?: SupabaseClient;
    listWebhooks?: () => Promise<AsaasWebhookConfig[]>;
    isConfigured?: boolean;
  } = {}
): Promise<AsaasWebhookHealth> {
  const configured =
    deps.isConfigured ??
    Boolean(process.env.ASAAS_API_KEY && process.env.BILLING_PROVIDER === "asaas");

  if (!configured) {
    return {
      checked: false,
      webhookCount: 0,
      interruptedCount: 0,
      disabledCount: 0,
      webhooks: [],
    };
  }

  const supabase = deps.supabase ?? supabaseAdminClient;
  const listWebhooks =
    deps.listWebhooks ??
    (async () => {
      const gateway = getPaymentGateway("asaas") as AsaasGateway;
      return gateway.listWebhooks();
    });

  const webhooks = await listWebhooks();
  const interrupted = webhooks.filter((w) => w.interrupted);
  const disabled = webhooks.filter((w) => !w.enabled);

  if (interrupted.length > 0 || disabled.length > 0) {
    const todayIso = new Date().toISOString().slice(0, 10);
    const alertPayload = {
      interruptedWebhooks: interrupted.map((w) => ({ id: w.id, url: w.url })),
      disabledWebhooks: disabled.map((w) => ({ id: w.id, url: w.url })),
      runbook: "Inspect failure root cause, then runbook PUT /v3/webhooks/{id} { interrupted: false }",
    };

    console.error("[CRITICAL][OPS-MON-01][asaas-webhooks]", JSON.stringify(alertPayload));

    await supabase
      .from("domain_outbox")
      .upsert(
        {
          event_type: "billing.webhook_interrupted",
          dedupe_key: `billing.asaas_webhook_interrupted:${todayIso}`,
          payload: alertPayload,
        },
        { onConflict: "dedupe_key", ignoreDuplicates: true }
      )
      .then(undefined, (err) => console.error("[OPS-MON-01] failed to enqueue outbox alert", err));
  }

  return {
    checked: true,
    webhookCount: webhooks.length,
    interruptedCount: interrupted.length,
    disabledCount: disabled.length,
    webhooks: webhooks.map((w) => ({
      id: w.id,
      url: w.url,
      enabled: w.enabled,
      interrupted: w.interrupted,
    })),
  };
}
