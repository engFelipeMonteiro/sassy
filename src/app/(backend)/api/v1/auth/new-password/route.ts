import { NextRequest, NextResponse } from "next/server";

import { errorResponse, HttpError, readJson, requireString } from "@/libs/server/http";
import { clientIp, enforceRateLimit, limits } from "@/libs/server/rateLimit";
import { createClient } from "@/libs/supabase/server";
import AuthService from "@/services/auth";

export async function POST(request: NextRequest) {
  try {
    const body = await readJson(request);
    const password = requireString(body.password, "password", 256);
    if (password.length < 8) throw new HttpError(400, "Password must have at least 8 characters");

    const authService = new AuthService(await createClient());
    const user = await authService.getUser();
    if (!user) throw new HttpError(401, "Not authenticated");
    await enforceRateLimit(limits.passwordUser(user.id));

    await authService.updatePassword(password).catch(() => {
      throw new HttpError(400, "Could not update password");
    });

    return NextResponse.json({ response: true }, { status: 200 });
  } catch (error) {
    return errorResponse(error, "auth/new-password");
  }
}
