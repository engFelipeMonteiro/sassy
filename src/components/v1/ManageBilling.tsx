"use client";

import { useRouter } from "next/navigation";

import { useEffect, useState } from "react";

import { useI18n } from "@/contexts/i18nContext";
import { useToast } from "@/contexts/ToastContext";

import ButtonComponent from "./Button";

export type BillingCapabilitiesDTO = {
  hostedCheckout: boolean;
  hostedPortal: boolean;
  inAppCancel: boolean;
  inAppPlanChange: boolean;
  invoiceLink: boolean;
  requiresTaxId: boolean;
  supportedMethods: readonly string[];
};

export type SubscriptionOverviewDTO = {
  orgId: string;
  plan: string;
  provider: string;
  capabilities: BillingCapabilitiesDTO;
  status: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  pendingInvoiceUrl: string | null;
  scheduledPlanId: string | null;
  hasPendingReplacement: boolean;
  hasBillingProfile: boolean;
};

export async function handleManageBilling(redirect: (url: string) => void): Promise<void> {
  const response = await fetch("/api/v1/payments/portal", { method: "POST" });
  if (!response.ok) {
    throw new Error("Failed to create billing portal session.");
  }
  const { url } = await response.json();
  redirect(url);
}

export default function ManageBilling({
  initialState,
  highlightTaxId = false,
}: {
  initialState?: SubscriptionOverviewDTO | null;
  highlightTaxId?: boolean;
}) {
  const router = useRouter();
  const { addToast } = useToast();
  const { translate } = useI18n("components.manage-billing");

  const [state, setState] = useState<SubscriptionOverviewDTO | null>(initialState ?? null);
  const [isActionLoading, setIsActionLoading] = useState(false);
  const [taxIdInput, setTaxIdInput] = useState("");
  const [maskedTaxId, setMaskedTaxId] = useState<string | null>(null);
  const [isSavingTaxId, setIsSavingTaxId] = useState(false);

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const subRes = await fetch("/api/v1/payments/subscription");
        if (subRes.ok && active) {
          const data: SubscriptionOverviewDTO = await subRes.json();
          setState(data);
          if (data.capabilities.requiresTaxId && data.hasBillingProfile) {
            const profRes = await fetch("/api/v1/orgs/billing-profile");
            if (profRes.ok && active) {
              const prof = await profRes.json();
              setMaskedTaxId(prof.maskedTaxId ?? null);
            }
          }
        }
      } catch {
        // Keep SSR state fallback
      }
    }
    load();
    return () => {
      active = false;
    };
  }, []);

  const caps = state?.capabilities;
  const showInvoiceBanner = Boolean(caps?.invoiceLink && state?.pendingInvoiceUrl);
  const showTaxIdSection = Boolean(caps?.requiresTaxId);
  const hasPaidOrActiveSub = Boolean(
    state?.status && ["active", "trialing", "past_due", "paused"].includes(state.status)
  );
  const canResume = Boolean(
    state?.status === "active" && state.cancelAtPeriodEnd && !state.hasPendingReplacement
  );

  async function saveTaxId() {
    setIsSavingTaxId(true);
    try {
      const res = await fetch("/api/v1/orgs/billing-profile", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ taxId: taxIdInput }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "CPF ou CNPJ inválido.");
      setMaskedTaxId(data.maskedTaxId ?? null);
      setTaxIdInput("");
      setState((prev) => (prev ? { ...prev, hasBillingProfile: true } : prev));
      addToast({
        id: Date.now().toString(),
        message: "Documento fiscal salvo",
        description: "CPF/CNPJ atualizado com segurança.",
        type: "success",
      });
      router.refresh();
    } catch (err) {
      addToast({
        id: Date.now().toString(),
        message: "Erro ao salvar CPF/CNPJ",
        description: err instanceof Error ? err.message : "Verifique os dígitos informados.",
        type: "error",
      });
    } finally {
      setIsSavingTaxId(false);
    }
  }

  async function handleCancel() {
    setIsActionLoading(true);
    try {
      const res = await fetch("/api/v1/payments/cancel", { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "Falha ao cancelar assinatura.");
      addToast({
        id: Date.now().toString(),
        message: "Cancelamento processado",
        description: "Seu acesso permanece ativo até o fim do período já pago.",
        type: "success",
      });
      router.refresh();
    } catch (err) {
      addToast({
        id: Date.now().toString(),
        message: "Erro ao cancelar",
        description: err instanceof Error ? err.message : "Tente novamente.",
        type: "error",
      });
    } finally {
      setIsActionLoading(false);
    }
  }

  async function handleResume() {
    setIsActionLoading(true);
    try {
      const res = await fetch("/api/v1/payments/resume", { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "Falha ao retomar assinatura.");
      if (data.invoiceUrl) {
        window.location.href = data.invoiceUrl;
        return;
      }
      addToast({
        id: Date.now().toString(),
        message: "Assinatura retomada",
        description: "A renovação automática foi reativada.",
        type: "success",
      });
      router.refresh();
    } catch (err) {
      addToast({
        id: Date.now().toString(),
        message: "Erro ao retomar assinatura",
        description: err instanceof Error ? err.message : "Tente novamente.",
        type: "error",
      });
    } finally {
      setIsActionLoading(false);
    }
  }

  return (
    <div className="space-y-4">
      {showInvoiceBanner && state?.pendingInvoiceUrl && (
        <div className="p-4 rounded-md border border-amber-300 bg-amber-50 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <p className="text-sm font-semibold text-amber-900">
              Cobrança pendente disponível
            </p>
            <p className="text-xs text-amber-800">
              Acesse a fatura para pagar via Pix, Boleto ou Cartão ou emitir a 2ª via.
            </p>
          </div>
          <a
            href={state.pendingInvoiceUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center justify-center px-4 py-2 text-sm font-semibold text-white bg-amber-600 hover:bg-amber-700 rounded-md"
          >
            Abrir fatura / 2ª via
          </a>
        </div>
      )}

      {showTaxIdSection && (
        <div
          className={`p-4 rounded-md border space-y-2 ${
            highlightTaxId || !state?.hasBillingProfile
              ? "border-indigo-300 bg-indigo-50"
              : "border-gray-200 bg-gray-50"
          }`}
        >
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1">
            <h3 className="text-sm font-semibold text-gray-900">
              CPF ou CNPJ para faturamento
            </h3>
            {maskedTaxId && (
              <span className="text-xs text-gray-600">Atual: {maskedTaxId}</span>
            )}
          </div>
          {!state?.hasBillingProfile && (
            <p className="text-xs text-indigo-800">
              Obrigatório informar um CPF ou CNPJ válido antes de assinar um plano neste provedor.
            </p>
          )}
          <div className="flex flex-col sm:flex-row gap-2">
            <input
              type="text"
              value={taxIdInput}
              onChange={(e) => setTaxIdInput(e.target.value)}
              placeholder="CPF ou CNPJ (alfanumérico suportado)"
              className="block w-full px-3 py-2 border border-gray-300 rounded-md bg-white sm:text-sm"
            />
            <ButtonComponent
              type="button"
              onClick={saveTaxId}
              isLoading={isSavingTaxId}
              size="small"
            >
              Salvar documento
            </ButtonComponent>
          </div>
        </div>
      )}

      {state?.scheduledPlanId && (
        <p className="text-sm text-indigo-700">
          Troca agendada para o plano <strong>{state.scheduledPlanId}</strong> no próximo ciclo.
        </p>
      )}

      {hasPaidOrActiveSub && (
        <div className="flex flex-wrap justify-between items-center gap-3">
          <div>
            <h2 className="text-xl font-semibold text-gray-800">
              {translate("title")}
            </h2>
            {state?.cancelAtPeriodEnd && state.currentPeriodEnd && (
              <p className="text-sm text-gray-600">
                Cancelamento agendado para{" "}
                {new Date(state.currentPeriodEnd).toLocaleDateString()}.
              </p>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            {caps?.hostedPortal && (
              <ButtonComponent
                onClick={async () => {
                  setIsActionLoading(true);
                  try {
                    await handleManageBilling(router.push);
                  } catch (error) {
                    console.error(error);
                  } finally {
                    setIsActionLoading(false);
                  }
                }}
                type="button"
                variant="outlined"
                isLoading={isActionLoading}
                size="small"
                className="text-indigo-600 hover:underline border border-indigo-600 rounded-sm px-4 py-2"
              >
                {translate("actions.proceed")}
              </ButtonComponent>
            )}

            {canResume && (
              <ButtonComponent
                onClick={handleResume}
                type="button"
                isLoading={isActionLoading}
                size="small"
              >
                Retomar assinatura
              </ButtonComponent>
            )}

            {caps?.inAppCancel && !state?.cancelAtPeriodEnd && state?.status !== "canceled" && (
              <ButtonComponent
                onClick={handleCancel}
                type="button"
                variant="outlined"
                isLoading={isActionLoading}
                size="small"
                className="text-red-600 border border-red-600 rounded-sm px-4 py-2"
              >
                Cancelar assinatura
              </ButtonComponent>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
