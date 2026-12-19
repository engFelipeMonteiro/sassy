import { NextResponse } from "next/server";

import { errorResponse, HttpError } from "@/libs/server/http";
import { enforceRateLimit, limits } from "@/libs/server/rateLimit";
import { createClient } from "@/libs/supabase/server";

/**
 * Triggers a Supabase reauthentication nonce/OTP email so an already logged-in
 * user can securely change their password in settings.
 */
export async function POST() {
  try {
    const supabase = await createClient();
    const { data: userData } = await supabase.auth.getUser();
    const user = userData?.user;
    if (!user) throw new HttpError(401, "Not authenticated");

    await enforceRateLimit([limits.passwordUser(user.id)]);

    const { error } = await supabase.auth.reauthenticate();
    if (error) throw new HttpError(400, "Could not send reauthentication code");

    return NextResponse.json({ response: { sent: true } }, { status: 200 });
  } catch (error) {
    return errorResponse(error, "auth/reauthenticate");
  }
}
