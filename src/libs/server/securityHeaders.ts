export type CspMode = "report-only" | "enforce";

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function isCsrfExemptPath(pathname: string): boolean {
  return (
    pathname === "/api/v1/payments/webhooks" ||
    pathname.startsWith("/api/v1/payments/webhooks/") ||
    pathname === "/api/v1/cron" ||
    pathname.startsWith("/api/v1/cron/")
  );
}

export function verifyCsrfOrigin(input: {
  method: string;
  pathname: string;
  originHeader: string | null;
  refererHeader: string | null;
  expectedProjectUrl?: string;
  fallbackRequestUrl: string;
}): { ok: true } | { ok: false; reason: string } {
  if (!MUTATING_METHODS.has(input.method.toUpperCase())) return { ok: true };
  if (!input.pathname.startsWith("/api/")) return { ok: true };
  if (isCsrfExemptPath(input.pathname)) return { ok: true };

  let candidateOrigin: string | null = null;
  if (input.originHeader) {
    try {
      candidateOrigin = new URL(input.originHeader).origin;
    } catch {
      return { ok: false, reason: "Invalid Origin header" };
    }
  } else if (input.refererHeader) {
    try {
      candidateOrigin = new URL(input.refererHeader).origin;
    } catch {
      return { ok: false, reason: "Invalid Referer header" };
    }
  }

  if (!candidateOrigin) {
    return { ok: false, reason: "Missing Origin and Referer headers" };
  }

  let expectedOrigin: string;
  try {
    expectedOrigin = new URL(input.expectedProjectUrl || input.fallbackRequestUrl).origin;
  } catch {
    expectedOrigin = new URL(input.fallbackRequestUrl).origin;
  }

  if (candidateOrigin !== expectedOrigin) {
    return { ok: false, reason: "Cross-origin request blocked" };
  }

  return { ok: true };
}

export function buildCspHeader(input: {
  nonce: string;
  supabaseUrl?: string;
  isDev: boolean;
}): string {
  const connectSources = ["'self'"];
  if (input.supabaseUrl) {
    try {
      const origin = new URL(input.supabaseUrl).origin;
      connectSources.push(origin, origin.replace(/^http/, "ws"));
    } catch {
      // Ignore malformed optional URL
    }
  }
  connectSources.push(
    "https://*.browser-intake-us5-datadoghq.com",
    "https://*.browser-intake-datadoghq.com"
  );

  const scriptSrc = [
    "'self'",
    `'nonce-${input.nonce}'`,
    "'strict-dynamic'",
    ...(input.isDev ? ["'unsafe-eval'"] : []),
  ].join(" ");

  return [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    `script-src ${scriptSrc}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data: https://fonts.gstatic.com",
    "worker-src 'self' blob:",
    `connect-src ${connectSources.join(" ")}`,
    "form-action 'self'",
  ].join("; ");
}

export function applySecurityHeaders(
  headers: Headers,
  input: {
    nonce: string;
    cspMode: CspMode;
    supabaseUrl?: string;
    isDev: boolean;
  }
): void {
  headers.set("X-Frame-Options", "DENY");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  if (!input.isDev) {
    headers.set("Strict-Transport-Security", "max-age=63072000; includeSubDomains; preload");
  }

  const fullCsp = buildCspHeader({
    nonce: input.nonce,
    supabaseUrl: input.supabaseUrl,
    isDev: input.isDev,
  });

  if (input.cspMode === "enforce") {
    headers.set("Content-Security-Policy", fullCsp);
    headers.delete("Content-Security-Policy-Report-Only");
  } else {
    headers.set("Content-Security-Policy", "frame-ancestors 'none'; object-src 'none'; base-uri 'self'");
    headers.set("Content-Security-Policy-Report-Only", fullCsp);
  }
}
