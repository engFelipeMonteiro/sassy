import { NextRequest, NextResponse } from "next/server";

import { Provider } from "@supabase/supabase-js";

import { errorResponse, HttpError, readJson } from "@/libs/server/http";
import { clientIp, enforceRateLimit, limits } from "@/libs/server/rateLimit";
import { createClient } from "@/libs/supabase/server";

// Only providers you actually enabled in Supabase.
const ALLOWED_PROVIDERS: Provider[] = ["google", "facebook", "twitter"];

export async function POST(request: NextRequest) {
  try {
    await enforceRateLimit([limits.oauthIp(await clientIp())]);
    const { provider } = await readJson<{ provider?: unknown }>(request);
    if (!ALLOWED_PROVIDERS.includes(provider as Provider)) {
      throw new HttpError(400, "Unsupported provider");
    }

    const supabase = await createClient();
    const { data, error } = await supabase.auth.signInWithOAuth({
      provider: provider as Provider,
      options: {
        redirectTo: `${process.env.NEXT_PUBLIC_PROJECT_URL}/confirm-signup?oauth=${provider}`,
      },
    });
    if (error) throw error;

    return NextResponse.json({ response: { url: data.url } }, { status: 200 });
  } catch (error) {
    return errorResponse(error, "auth/oauth");
  }
}
