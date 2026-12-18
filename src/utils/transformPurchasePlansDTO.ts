export interface InputData {
  id: string;
  planId: string;
  planName: string;
  interval: "month" | "year";
  amountMinor: number;
  currency: string;
}

export interface Plan {
  id: "starter" | "creator" | "pro";
  name: string;
  priceMonthly: string;
  priceAnnual: string;
  idMonthly: string;
  idAnnual: string;
  description: string;
  features: string[];
  extraFeatures: string;
}

type PlanDetails = Omit<Plan, "priceMonthly" | "priceAnnual" | "idMonthly" | "idAnnual">;

export function formatCatalogPrice(
  amountMinor: number,
  currency: string,
  interval: "month" | "year",
  locale = "en-US"
): string {
  const majorAmount = amountMinor / 100;
  const hasCents = amountMinor % 100 !== 0;

  const formattedAmount = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: currency.toUpperCase(),
    minimumFractionDigits: hasCents ? 2 : 0,
    maximumFractionDigits: 2,
  }).format(majorAmount);

  const isPt = locale.toLowerCase().startsWith("pt");
  const intervalLabel = interval === "month" ? (isPt ? "mês" : "month") : isPt ? "ano" : "year";
  return `${formattedAmount}/${intervalLabel}`;
}

export function transformPurchasePlansDTO(
  data: InputData[],
  translate: (key: string) => string,
  locale = "en-US"
): Plan[] {
  const planDetails: Record<"starter" | "creator" | "pro", PlanDetails> = {
    starter: {
      id: "starter",
      name: translate("components.pricing.plans.starter.title"),
      description: translate("components.pricing.plans.starter.description"),
      features: [
        translate("components.pricing.plans.starter.features.first"),
        translate("components.pricing.plans.starter.features.second"),
        translate("components.pricing.plans.starter.features.third"),
      ],
      extraFeatures: translate("components.pricing.plans.starter.extra"),
    },
    creator: {
      id: "creator",
      name: translate("components.pricing.plans.creator.title"),
      description: translate("components.pricing.plans.creator.description"),
      features: [
        translate("components.pricing.plans.creator.features.first"),
        translate("components.pricing.plans.creator.features.second"),
        translate("components.pricing.plans.creator.features.third"),
      ],
      extraFeatures: translate("components.pricing.plans.creator.extra"),
    },
    pro: {
      id: "pro",
      name: translate("components.pricing.plans.pro.title"),
      description: translate("components.pricing.plans.pro.description"),
      features: [
        translate("components.pricing.plans.pro.features.first"),
        translate("components.pricing.plans.pro.features.second"),
        translate("components.pricing.plans.pro.features.third"),
      ],
      extraFeatures: translate("components.pricing.plans.pro.extra"),
    },
  };

  const plansMap: Partial<Record<"starter" | "creator" | "pro", Plan>> = {};

  if (Array.isArray(data)) {
    for (const item of data) {
      const key = item.planId.toLowerCase() as "starter" | "creator" | "pro";
      const details = planDetails[key];
      if (!details) continue;

      if (!plansMap[key]) {
        plansMap[key] = {
          ...details,
          priceMonthly: "",
          priceAnnual: "",
          idMonthly: "",
          idAnnual: "",
        };
      }

      const target = plansMap[key]!;
      const formatted = formatCatalogPrice(item.amountMinor, item.currency, item.interval, locale);

      if (item.interval === "month") {
        target.priceMonthly = formatted;
        target.idMonthly = item.id;
      } else if (item.interval === "year") {
        target.priceAnnual = formatted;
        target.idAnnual = item.id;
      }
    }
  }

  return (["starter", "creator", "pro"] as const)
    .map((key) => plansMap[key])
    .filter((plan): plan is Plan => Boolean(plan));
}
