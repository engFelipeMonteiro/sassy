import { NextRequest, NextResponse } from "next/server";

import { errorResponse, HttpError, readJson, requireString } from "@/libs/server/http";
import { clientIp, enforceRateLimit, limits } from "@/libs/server/rateLimit";
import { createClient } from "@/libs/supabase/server";
import AuthService from "@/services/auth";
import { isValidEmail } from "@/utils/isValidEmail";

export async function POST(request: NextRequest) {
  try {
    const body = await readJson(request);
    const email = requireString(body.email, "email", 254).toLowerCase();
    const password = requireString(body.password, "password", 256);
    await enforceRateLimit(limits.signupIp(await clientIp()));

    if (!isValidEmail(email)) throw new HttpError(400, "Invalid email");
    if (password.length < 8) throw new HttpError(400, "Password must have at least 8 characters");

    const authService = new AuthService(await createClient());
    const user = await authService.signUp(email, password).catch((e) => {
      console.error("[auth/signup]", e);
      throw new HttpError(400, "Could not create account");
    });

    // Supabase returns an obfuscated user for already-registered emails
    // (with email confirmation on), so this doesn't reveal existing accounts.
    return NextResponse.json({ response: { id: user?.id } }, { status: 200 });
  } catch (error) {
    return errorResponse(error, "auth/signup");
  }
}
