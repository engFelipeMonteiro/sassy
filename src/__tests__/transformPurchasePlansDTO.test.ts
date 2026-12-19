import { isPlanRankSufficient } from "@/components/v1/Dashboard/Menu";
import { InputData, transformPurchasePlansDTO } from "@/utils/transformPurchasePlansDTO";

const t = (key: string) => key;

describe("transformPurchasePlansDTO & Dashboard Menu tier gating (BIL-CAT-01)", () => {
  it("formats catalog prices using exact amountMinor and Intl.NumberFormat without 6x multiplier", () => {
    const input: InputData[] = [
      {
        id: "uuid-starter-m",
        planId: "starter",
        planName: "Starter",
        interval: "month",
        amountMinor: 2990,
        currency: "brl",
      },
      {
        id: "uuid-starter-y",
        planId: "starter",
        planName: "Starter",
        interval: "year",
        amountMinor: 29900,
        currency: "brl",
      },
      {
        id: "uuid-pro-m",
        planId: "pro",
        planName: "Pro",
        interval: "month",
        amountMinor: 9900,
        currency: "usd",
      },
    ];

    const brlPlans = transformPurchasePlansDTO(input.slice(0, 2), t, "pt-BR");
    expect(brlPlans).toHaveLength(1);
    expect(brlPlans[0].id).toBe("starter");
    expect(brlPlans[0].idMonthly).toBe("uuid-starter-m");
    expect(brlPlans[0].idAnnual).toBe("uuid-starter-y");
    expect(brlPlans[0].priceMonthly).toMatch(/R\$.*29,90\/mês/);
    expect(brlPlans[0].priceAnnual).toMatch(/R\$.*299\/ano/);

    const usdPlans = transformPurchasePlansDTO([input[2]], t, "en-US");
    expect(usdPlans[0].priceMonthly).toBe("$99/month");
  });

  it("does not allow starter plan to unlock creator-ranked tabs in Menu", () => {
    expect(isPlanRankSufficient("starter", "free")).toBe(true);
    expect(isPlanRankSufficient("starter", "starter")).toBe(true);
    expect(isPlanRankSufficient("starter", "creator")).toBe(false);
    expect(isPlanRankSufficient("starter", "pro")).toBe(false);

    expect(isPlanRankSufficient("creator", "starter")).toBe(true);
    expect(isPlanRankSufficient("creator", "creator")).toBe(true);
    expect(isPlanRankSufficient("creator", "pro")).toBe(false);
    expect(isPlanRankSufficient("pro", "creator")).toBe(true);
  });
});
