import { NextResponse } from "next/server";

export class HttpError extends Error {
  constructor(
    public status: number,
    public publicMessage: string,
    public code?: string
  ) {
    super(publicMessage);
  }
}

/**
 * Converts any thrown value into a safe JSON response.
 * Internal details are logged server-side and never returned to the client.
 */
export function errorResponse(error: unknown, context = "api"): NextResponse {
  if (error instanceof HttpError) {
    return NextResponse.json(
      {
        error: error.publicMessage,
        ...(error.code ? { code: error.code } : {}),
      },
      { status: error.status }
    );
  }
  console.error(`[${context}]`, error);
  return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
}

export async function readJson<T = Record<string, unknown>>(request: Request): Promise<T> {
  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (!contentType.includes("application/json")) {
    throw new HttpError(415, "Content-Type must be application/json");
  }

  try {
    const body = await request.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
    return body as T;
  } catch {
    throw new HttpError(400, "Invalid JSON body");
  }
}

export function requireString(value: unknown, field: string, maxLength = 512): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > maxLength) {
    throw new HttpError(400, `Invalid or missing field: ${field}`);
  }
  return value.trim();
}
