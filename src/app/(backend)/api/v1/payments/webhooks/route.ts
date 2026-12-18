/**
 * Deprecated Stripe webhook alias kept for one release window so existing
 * webhook endpoints continue working while migrating to `/api/v1/payments/webhooks/stripe`.
 */
export { POST } from "./stripe/route";
