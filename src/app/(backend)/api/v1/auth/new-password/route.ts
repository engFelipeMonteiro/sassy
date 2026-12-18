import { NextRequest, NextResponse } from "next/server";

import { createClient as createEphemeralClient } from "@supabase/supabase-js";

import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "@/constants/auth";
import { hasRecentRecoveryAmr } from "@/libs/server/amr";
import { errorResponse, HttpError, readJson, requireString } from "@/libs/server/http";
import { enforceRateLimit, limits } from "@/libs/server/rateLimit";
import { createClient } from "@/libs/supabase/server";
import AuthService from "@/services/auth";

async function verifyCurrentPasswordEphemeral(email: string, currentPassword: string): Promise<boolean> {
  const client = createEphemeralClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    }
  );
  const { error } = await client.auth.signInWithPassword({ email, password: currentPassword });
  await client.auth.signOut({ scope: "local" }).catch(() => undefined);
  return !error;
}

export async function POST(request: NextRequest) {
  try {
    const body = await readJson<{
      password?: unknown;
      nonce?: unknown;
      currentPassword?: unknown;
    }>(request);

    const password = requireString(body.password, "password", MAX_PASSWORD_LENGTH);
    if (password.length < MIN_PASSWORD_LENGTH) {
      throw new HttpError(400, `Password must have at least ${MIN_PASSWORD_LENGTH} characters`);
    }

    const supabase = await createClient();
    const authService = new AuthService(supabase);
    const user = await authService.getUser();
    if (!user) throw new HttpError(401, "Not authenticated");

    await enforceRateLimit([limits.passwordUser(user.id)]);

    const { data: claimsData } = await supabase.auth.getClaims();
    const isRecentRecovery = hasRecentRecoveryAmr(
      claimsData?.claims as Record<string, unknown> | undefined
    );

    const nonce = typeof body.nonce === "string" && body.nonce.trim() !== ""
      ? requireString(body.nonce, "nonce", 64)
      : undefined;

    const currentPassword = typeof body.currentPassword === "string" && body.currentPassword.length > 0
      ? requireString(body.currentPassword, "currentPassword", MAX_PASSWORD_LENGTH)
      : undefined;

    if (isRecentRecovery) {
      await authService.updatePassword(password).catch(() => {
        throw new HttpError(400, "Could not update password");
      });
    } else if (nonce) {
      await authService.updatePassword(password, nonce).catch(() => {
        throw new HttpError(400, "Could not update password");
      });
    } else if (currentPassword && user.email) {
      const verified = await verifyCurrentPasswordEphemeral(user.email, currentPassword);
      if (!verified) throw new HttpError(403, "Current password is invalid");
      await authService.updatePassword(password).catch(() => {
        throw new HttpError(400, "Could not update password");
      });
    } else {
      throw new HttpError(403, "Reauthentication required to change password");
    }

    await supabase.auth.signOut({ scope: "others" }).catch((e) => {
      console.error("[auth/new-password] signOut others failed", e);
    });

    return NextResponse.json({ response: true }, { status: 200 });
  } catch (error) {
    return errorResponse(error, "auth/new-password");
  }
}
