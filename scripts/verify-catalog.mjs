#!/usr/bin/env node
import { createClient } from "@supabase/supabase-js";
import Stripe from "stripe";

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const supabaseSecretKey = process.env.SUPABASE_SECRET_KEY;
const stripeSecretKey = process.env.STRIPE_SECRET_KEY;

if (!supabaseUrl || !supabaseSecretKey || !stripeSecretKey) {
  console.error(
    "[catalog:verify] Missing required env vars: NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SECRET_KEY, STRIPE_SECRET_KEY"
  );
  process.exit(1);
}

const supabase = createClient(supabaseUrl, supabaseSecretKey, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
});

const stripe = new Stripe(stripeSecretKey, { apiVersion: "2025-08-27.basil" });

async function main() {
  const { data: rows, error } = await supabase
    .from("plan_prices")
    .select("id, plan_id, interval, currency, amount_minor, external_price_id, active")
    .eq("provider", "stripe")
    .eq("active", true);

  if (error) {
    console.error("[catalog:verify] Failed to query plan_prices:", error.message);
    process.exit(1);
  }

  if (!rows || rows.length === 0) {
    console.log("[catalog:verify] No active Stripe rows in plan_prices.");
    return;
  }

  const mismatches = [];

  for (const row of rows) {
    if (!row.external_price_id) {
      mismatches.push({ id: row.id, planId: row.plan_id, reason: "Missing external_price_id" });
      continue;
    }

    let remote;
    try {
      remote = await stripe.prices.retrieve(row.external_price_id);
    } catch (err) {
      mismatches.push({
        id: row.id,
        planId: row.plan_id,
        externalPriceId: row.external_price_id,
        reason: err instanceof Error ? err.message : "Failed to retrieve Stripe price",
      });
      continue;
    }

    if (!remote.active) {
      mismatches.push({ id: row.id, externalPriceId: row.external_price_id, reason: "Stripe price inactive" });
    }
    if (remote.unit_amount !== Number(row.amount_minor)) {
      mismatches.push({
        id: row.id,
        externalPriceId: row.external_price_id,
        reason: `unit_amount mismatch: DB=${row.amount_minor}, Stripe=${remote.unit_amount}`,
      });
    }
    if (remote.currency.toLowerCase() !== String(row.currency).toLowerCase()) {
      mismatches.push({
        id: row.id,
        externalPriceId: row.external_price_id,
        reason: `currency mismatch: DB=${row.currency}, Stripe=${remote.currency}`,
      });
    }
    if (remote.recurring?.interval !== row.interval) {
      mismatches.push({
        id: row.id,
        externalPriceId: row.external_price_id,
        reason: `interval mismatch: DB=${row.interval}, Stripe=${remote.recurring?.interval ?? "null"}`,
      });
    }
  }

  if (mismatches.length > 0) {
    console.error("[catalog:verify] Catalog drift detected:", JSON.stringify(mismatches, null, 2));
    process.exit(1);
  }

  console.log(`[catalog:verify] Verified ${rows.length} active Stripe catalog price(s) with 0 divergences.`);
}

main().catch((err) => {
  console.error("[catalog:verify] Unexpected error:", err);
  process.exit(1);
});
