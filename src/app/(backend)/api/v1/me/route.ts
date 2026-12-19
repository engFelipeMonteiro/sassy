import { NextResponse } from "next/server";

import { getRequestContext } from "@/libs/server/context";
import { errorResponse } from "@/libs/server/http";

/** Minimal profile of the caller + active org. Returns {} when anonymous. */
export async function GET() {
  try {
    const ctx = await getRequestContext();
    if (!ctx) return NextResponse.json({}, { status: 200 });

    const { user, org, plan } = ctx;
    return NextResponse.json(
      {
        id: user.id,
        email: user.email,
        user_metadata: { name: user.user_metadata?.name, avatar_url: user.user_metadata?.avatar_url },
        org: { id: org.id, name: org.name, role: org.role, isPersonal: org.isPersonal },
        plan,
      },
      { status: 200 }
    );
  } catch (error) {
    return errorResponse(error, "me");
  }
}
