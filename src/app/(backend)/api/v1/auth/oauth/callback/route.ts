import { NextRequest, NextResponse } from "next/server";

import { errorResponse, HttpError, readJson, requireString } from "@/libs/server/http";
import { clientIp, enforceRateLimit, limits } from "@/libs/server/rateLimit";
import { createClient } from "@/libs/supabase/server";

export async function POST(request: NextRequest) {
  try {
    const body = await readJson(request);
    const code = requireString(body.code, "code", 1024);
    await enforceRateLimit([limits.oauthIp(await clientIp())]);

    const supabase = await createClient();
    const { data, error } = await supabase.auth.exchangeCodeForSession(code);
    if (error) throw new HttpError(400, "Invalid OAuth code");

    // Session is stored in httpOnly cookies; don't echo tokens back to JS.
    return NextResponse.json({ response: { user: { id: data.user?.id } } }, { status: 200 });
  } catch (error) {
    return errorResponse(error, "auth/oauth/callback");
  }
}
