import { NextRequest, NextResponse } from "next/server";

import { errorResponse, HttpError, readJson, requireString } from "@/libs/server/http";
import { createClient } from "@/libs/supabase/server";
import AuthService from "@/services/auth";

export async function POST(request: NextRequest) {
  try {
    const body = await readJson(request);
    const email = requireString(body.email, "email", 254).toLowerCase();
    const password = requireString(body.password, "password", 256);

    const authService = new AuthService(await createClient());
    const user = await authService.signIn(email, password).catch(() => {
      throw new HttpError(401, "Invalid email or password");
    });

    return NextResponse.json({ response: { id: user?.id } }, { status: 200 });
  } catch (error) {
    return errorResponse(error, "auth/signin");
  }
}
