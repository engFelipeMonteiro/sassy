import { NextRequest, NextResponse } from "next/server";

import { errorResponse, readJson, requireString } from "@/libs/server/http";
import { clientIp, enforceRateLimit, limits } from "@/libs/server/rateLimit";
import { createClient } from "@/libs/supabase/server";
import AuthService from "@/services/auth";

export async function POST(request: NextRequest) {
  try {
    const body = await readJson(request);
    const email = requireString(body.email, "email", 254).toLowerCase();
    await enforceRateLimit([limits.forgotIp(await clientIp()), limits.forgotEmail(email)]);

    const authService = new AuthService(await createClient());
    // Always answer 200 so the endpoint can't be used to discover accounts.
    await authService.forgotPassword(email).catch((e) => console.error("[auth/forgot-password]", e));

    return NextResponse.json({ response: true }, { status: 200 });
  } catch (error) {
    return errorResponse(error, "auth/forgot-password");
  }
}
