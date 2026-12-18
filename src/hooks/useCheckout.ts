import { GetMeBridge } from "@/bridges/getMe";
import { Plan } from "@/components/v1/Pricing/PlanCard";
import { useToast } from "@/contexts/ToastContext";

export const useCheckout = () => {
  const { addToast } = useToast();

  const handleCheckout = async ({
    plan,
    isAnnual,
    setIsLoading,
    usePlanChange = false,
  }: {
    plan: Plan;
    isAnnual: boolean;
    setIsLoading: (isLoading: boolean) => void;
    usePlanChange?: boolean;
  }) => {
    if (plan.id === "free") {
      return;
    }

    setIsLoading(true);

    try {
      const getMeBridge = new GetMeBridge();
      const auth = await getMeBridge.execute();

      if (!auth?.id) {
        window.location.href = "/signin";
        return;
      }

      const planPriceId = isAnnual ? plan.idAnnual : plan.idMonthly;

      if (usePlanChange) {
        const changeRes = await fetch("/api/v1/payments/change-plan", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ planPriceId }),
        });
        const changeData = await changeRes.json();
        if (!changeRes.ok) {
          throw new Error(changeData?.error || "Error changing subscription plan");
        }
        if (changeData?.invoiceUrl) {
          window.location.href = changeData.invoiceUrl;
          return;
        }
        addToast({
          id: Date.now().toString(),
          message:
            changeData?.status === "scheduled" ? "Alteração agendada" : "Plano atualizado",
          description:
            changeData?.status === "scheduled"
              ? "O novo plano entrará em vigor no próximo ciclo."
              : "Sua assinatura foi atualizada.",
          type: "success",
        });
        setIsLoading(false);
        return;
      }

      const response = await fetch("/api/v1/payments/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // Only the internal catalog price UUID is sent; org, plan and trial are resolved on the server.
        body: JSON.stringify({ planPriceId }),
      });

      const data = await response.json();
      if (response.status === 422 && data?.code === "TAX_ID_REQUIRED") {
        addToast({
          id: Date.now().toString(),
          message: "CPF ou CNPJ obrigatório",
          description: "Cadastre seu CPF ou CNPJ na página de assinatura para continuar.",
          type: "info",
        });
        window.location.href = "/dashboard/subscription?setupTaxId=1";
        return;
      }

      if (!response.ok || !data?.url) {
        throw new Error(data?.error || "Error during payment checkout");
      }

      // Provider-agnostic: the server returns the hosted checkout or invoice URL.
      window.location.href = data.url;
    } catch (error) {
      console.error("Error during payment checkout:", error);
      addToast({
        id: Date.now().toString(),
        message: "Error during Checkout",
        description:
          error instanceof Error
            ? error.message
            : "An error occurred while processing your request. Please try again later.",
        type: "error",
      });
      setIsLoading(false);
    }
  };

  return { handleCheckout };
};
