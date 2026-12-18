import "server-only";

import crypto from "node:crypto";

import { HttpError } from "@/libs/server/http";

function sha256(value: string): Buffer {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

/**
 * Validates `Authorization: Bearer <CRON_SECRET>` using constant-time digest comparison.
 */
export function requireCronSecret(
  request: Request,
  configuredSecret: string | undefined = process.env.CRON_SECRET
): void {
  if (!configuredSecret || configuredSecret.length < 16) {
    throw new HttpError(503, "Cron secret is not configured");
  }

  const header = request.headers.get("authorization");
  if (!header) {
    throw new HttpError(401, "Missing authorization header");
  }

  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    throw new HttpError(401, "Invalid authorization scheme");
  }

  const provided = match[1].trim();
  const expectedDigest = sha256(configuredSecret);
  const providedDigest = sha256(provided);

  if (!crypto.timingSafeEqual(expectedDigest, providedDigest)) {
    throw new HttpError(401, "Invalid cron secret");
  }
}
