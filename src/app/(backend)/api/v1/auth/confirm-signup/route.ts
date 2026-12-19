import { NextRequest, NextResponse } from "next/server";

import { errorResponse, HttpError, readJson, requireString } from "@/libs/server/http";
import { clientIp, enforceRateLimit, limits } from "@/libs/server/rateLimit";
import { createClient } from "@/libs/supabase/server";
import AuthService from "@/services/auth";

export async function POST(request: NextRequest) {
  try {
    const body = await readJson(request);
    const token = requireString(body.token, "token", 1024);
    await enforceRateLimit([limits.confirmIp(await clientIp())]);

    const authService = new AuthService(await createClient());
    const user = await authService.confirmEmail(token, "signup").catch(() => {
      throw new HttpError(400, "Invalid or expired confirmation link");
    });

    return NextResponse.json({ response: { id: user?.id } }, { status: 200 });
  } catch (error) {
    return errorResponse(error, "auth/confirm-signup");
  }
}
