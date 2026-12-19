import { cookies } from "next/headers";
import { NextRequest, NextResponse } from "next/server";

import { getPaymentGateway } from "@/libs/server/billing";
import { errorResponse, HttpError } from "@/libs/server/http";
import { createClient } from "@/libs/supabase/server";
import BillingRepository from "@/services/billing";
import { loadTranslationsSSR } from "@/utils/loadTranslationsSSR";
import { InputData, transformPurchasePlansDTO } from "@/utils/transformPurchasePlansDTO";

export async function GET(request: NextRequest) {
  try {
    const cookieLocale = (await cookies()).get("locale")?.value || "en-US";
    const { translate, locale } = await loadTranslationsSSR(cookieLocale);

    const requestedCurrency = new URL(request.url).searchParams.get("currency")?.toLowerCase();
    if (requestedCurrency && !/^[a-z]{3}$/.test(requestedCurrency)) {
      throw new HttpError(400, "Invalid currency");
    }

    const gateway = getPaymentGateway();
    const repo = new BillingRepository(await createClient());

    let prices = await repo.listActiveCatalogPrices(gateway.id, requestedCurrency);
    if (prices.length === 0 && requestedCurrency) {
      prices = await repo.listActiveCatalogPrices(gateway.id);
    }

    const data: InputData[] = prices.map((p) => ({
      id: p.id,
      planId: p.planId,
      planName: p.planName,
      interval: p.interval,
      amountMinor: p.amountMinor,
      currency: p.currency,
    }));

    return NextResponse.json(transformPurchasePlansDTO(data, translate, locale), { status: 200 });
  } catch (error) {
    return errorResponse(error, "plans");
  }
}
