import { NextRequest, NextResponse } from "next/server";

import { MAX_PASSWORD_LENGTH } from "@/constants/auth";
import { errorResponse, HttpError, readJson, requireString } from "@/libs/server/http";
import { clientIp, enforceRateLimit, limits } from "@/libs/server/rateLimit";
import { createClient } from "@/libs/supabase/server";
import AuthService from "@/services/auth";

export async function POST(request: NextRequest) {
  try {
    const body = await readJson(request);
    const email = requireString(body.email, "email", 254).toLowerCase();
    const password = requireString(body.password, "password", MAX_PASSWORD_LENGTH);
    const ip = await clientIp();
    await enforceRateLimit([
      limits.signinIp(ip),
      limits.signinIpEmail(ip, email),
      limits.signinEmailGlobal(email),
    ]);

    const authService = new AuthService(await createClient());
    const user = await authService.signIn(email, password).catch(() => {
      throw new HttpError(401, "Invalid email or password");
    });

    return NextResponse.json({ response: { id: user?.id } }, { status: 200 });
  } catch (error) {
    return errorResponse(error, "auth/signin");
  }
}
