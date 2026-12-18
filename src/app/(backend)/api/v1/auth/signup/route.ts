import { NextRequest, NextResponse } from "next/server";

import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "@/constants/auth";
import { recordUserConsent } from "@/libs/server/consent";
import { errorResponse, HttpError, readJson, requireString } from "@/libs/server/http";
import { clientIp, enforceRateLimit, limits } from "@/libs/server/rateLimit";
import { createClient } from "@/libs/supabase/server";
import AuthService from "@/services/auth";
import { isValidEmail } from "@/utils/isValidEmail";

export async function POST(request: NextRequest) {
  try {
    const body = await readJson<{
      email?: unknown;
      password?: unknown;
      termsAccepted?: unknown;
    }>(request);
    const email = requireString(body.email, "email", 254).toLowerCase();
    const password = requireString(body.password, "password", MAX_PASSWORD_LENGTH);
    const ip = await clientIp();
    await enforceRateLimit([limits.signupIp(ip)]);

    if (!isValidEmail(email)) throw new HttpError(400, "Invalid email");
    if (password.length < MIN_PASSWORD_LENGTH) {
      throw new HttpError(400, `Password must have at least ${MIN_PASSWORD_LENGTH} characters`);
    }
    if (body.termsAccepted !== true) {
      throw new HttpError(400, "Terms of service must be accepted");
    }

    const authService = new AuthService(await createClient());
    const user = await authService.signUp(email, password).catch((e) => {
      console.error("[auth/signup]", e);
      throw new HttpError(400, "Could not create account");
    });

    // Skip obfuscated fake users returned by Supabase for already-registered emails.
    const isRealNewUser =
      Boolean(user?.id) &&
      (!Array.isArray(user?.identities) || user.identities.length > 0);

    if (isRealNewUser && user?.id) {
      await recordUserConsent({
        userId: user.id,
        ip,
        userAgent: request.headers.get("user-agent"),
      }).catch((e) => console.error("[auth/signup] consent recording failed", e));
    }

    // Supabase returns an obfuscated user for already-registered emails
    // (with email confirmation on), so this doesn't reveal existing accounts.
    return NextResponse.json({ response: { id: user?.id } }, { status: 200 });
  } catch (error) {
    return errorResponse(error, "auth/signup");
  }
}
