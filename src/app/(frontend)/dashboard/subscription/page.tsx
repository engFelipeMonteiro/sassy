import { redirect } from "next/navigation";

import ManageBilling from "@/components/v1/ManageBilling";
import PricingSection from "@/components/v1/Pricing";
import { getRequestContext } from "@/libs/server/context";
import { capitalize } from "@/utils/capitalize";
import { loadTranslationsSSR } from "@/utils/loadTranslationsSSR";

export default async function Subscription() {
  const { translate } = await loadTranslationsSSR();
  const ctx = await getRequestContext();
  if (!ctx) redirect("/signin");
  const plan = ctx.plan as "free" | "starter" | "creator" | "pro";
  const canManageBilling = ctx.org.role === "owner" || ctx.org.role === "admin";

  const currentPlanText = translate("pages.subscription.plan.description");
  const currentPlan = capitalize(plan);

  return (
    <div className="bg-white">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-12">
        <div className="bg-white p-6 rounded-lg shadow-md space-y-6">
          <div className="space-y-4">
            <div className="flex justify-between items-center">
              <div>
                <h2 className="text-2xl font-semibold text-gray-800">
                  {translate("pages.subscription.plan.title")}
                </h2>
                <p className="text-lg text-gray-600">
                  {currentPlanText.replace("{plan}", currentPlan)}
                </p>
              </div>
            </div>
            {plan !== "free" && canManageBilling && <ManageBilling />}
          </div>
        </div>
        <div className="mt-12">
          <PricingSection selectedOption={plan} />
        </div>
      </div>
    </div>
  );
}
