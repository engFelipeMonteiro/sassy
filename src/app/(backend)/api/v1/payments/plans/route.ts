import { cookies } from "next/headers";
import { NextRequest, NextResponse } from "next/server";

import { getBillingProvider } from "@/libs/server/billing";
import { errorResponse, HttpError } from "@/libs/server/http";
import { loadTranslationsSSR } from "@/utils/loadTranslationsSSR";
import { InputData, transformPurchasePlansDTO } from "@/utils/transformPurchasePlansDTO";

export async function GET(request: NextRequest) {
  try {
    const locale = (await cookies()).get("locale")?.value || "en-US";
    const { translate } = await loadTranslationsSSR(locale);

    const currency = new URL(request.url).searchParams.get("currency");
    if (!currency || !/^[a-z]{3}$/i.test(currency)) throw new HttpError(400, "Invalid currency");

    const prices = await getBillingProvider().listPrices();
    const data: InputData[] = prices.map((p) => ({
      id: p.id,
      plan: p.plan,
      productName: p.productName,
      description: p.description,
      interval: p.interval,
      amount: p.amount,
      currency: p.currency,
    }));

    return NextResponse.json(await transformPurchasePlansDTO(data, translate, currency), { status: 200 });
  } catch (error) {
    return errorResponse(error, "plans");
  }
}
