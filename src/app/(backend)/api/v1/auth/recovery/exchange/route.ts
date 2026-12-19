import { NextRequest, NextResponse } from "next/server";

import { errorResponse, HttpError, readJson, requireString } from "@/libs/server/http";
import { clientIp, enforceRateLimit, limits } from "@/libs/server/rateLimit";
import { createClient } from "@/libs/supabase/server";

/**
 * Exchanges a password-recovery token_hash (cross-device primary flow) or
 * PKCE code (fallback) for an httpOnly Supabase session. Rejects any token
 * type other than "recovery".
 */
export async function POST(request: NextRequest) {
  try {
    await enforceRateLimit([limits.recoveryIp(await clientIp())], { mode: "fail-closed" });

    const body = await readJson<{
      tokenHash?: unknown;
      type?: unknown;
      code?: unknown;
    }>(request);

    if (body.type !== undefined && body.type !== "recovery") {
      throw new HttpError(400, "Invalid recovery token type");
    }

    const supabase = await createClient();

    if (typeof body.tokenHash === "string" && body.tokenHash.trim() !== "") {
      if (body.type !== "recovery") {
        throw new HttpError(400, "Invalid recovery token type");
      }
      const tokenHash = requireString(body.tokenHash, "tokenHash", 1024);
      const { error } = await supabase.auth.verifyOtp({
        token_hash: tokenHash,
        type: "recovery",
      });
      if (error) throw new HttpError(400, "Invalid or expired recovery link");
      return NextResponse.json({ response: { ok: true } }, { status: 200 });
    }

    if (typeof body.code === "string" && body.code.trim() !== "") {
      const code = requireString(body.code, "code", 1024);
      const { error } = await supabase.auth.exchangeCodeForSession(code);
      if (error) throw new HttpError(400, "Invalid or expired recovery link");
      return NextResponse.json({ response: { ok: true } }, { status: 200 });
    }

    throw new HttpError(400, "Missing recovery token");
  } catch (error) {
    return errorResponse(error, "auth/recovery/exchange");
  }
}
