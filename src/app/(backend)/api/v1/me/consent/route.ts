import { NextRequest, NextResponse } from "next/server";

import { CURRENT_TERMS_VERSION } from "@/constants/auth";
import { recordUserConsent } from "@/libs/server/consent";
import { requireContext } from "@/libs/server/context";
import { errorResponse, HttpError, readJson } from "@/libs/server/http";
import { clientIp, enforceRateLimit, limits } from "@/libs/server/rateLimit";

export async function POST(request: NextRequest) {
  try {
    const { user } = await requireContext(undefined, { requireConsent: false });
    await enforceRateLimit([limits.consentUser(user.id)]);

    const body = await readJson<{ accepted?: unknown }>(request);
    if (body.accepted !== true) {
      throw new HttpError(400, "Terms acceptance is required");
    }

    await recordUserConsent({
      userId: user.id,
      ip: await clientIp(),
      userAgent: request.headers.get("user-agent"),
    });

    return NextResponse.json(
      { response: { accepted: true, termsVersion: CURRENT_TERMS_VERSION } },
      { status: 200 }
    );
  } catch (error) {
    return errorResponse(error, "me/consent");
  }
}
