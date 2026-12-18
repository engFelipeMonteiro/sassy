import "server-only";

import { createHash } from "crypto";

import { SupabaseClient } from "@supabase/supabase-js";

import { CURRENT_TERMS_VERSION } from "@/constants/auth";
import { supabaseAdminClient } from "@/libs/supabase/admin";

export function hashClientIp(ip: string): string | null {
  const normalized = ip.trim();
  if (!normalized || normalized === "unknown") return null;
  return createHash("sha256").update(normalized).digest("hex");
}

export async function recordUserConsent(input: {
  userId: string;
  ip: string;
  userAgent?: string | null;
  termsVersion?: string;
}): Promise<void> {
  const { error } = await supabaseAdminClient
    .from("user_consents")
    .upsert(
      {
        user_id: input.userId,
        terms_version: input.termsVersion ?? CURRENT_TERMS_VERSION,
        ip_hash: hashClientIp(input.ip),
        user_agent: input.userAgent ? input.userAgent.slice(0, 512) : null,
      },
      { onConflict: "user_id,terms_version", ignoreDuplicates: true }
    );
  if (error) throw error;
}

export async function hasAcceptedCurrentTerms(
  supabase: SupabaseClient,
  userId: string,
  termsVersion = CURRENT_TERMS_VERSION
): Promise<boolean> {
  const { data, error } = await supabase
    .from("user_consents")
    .select("terms_version")
    .eq("user_id", userId)
    .eq("terms_version", termsVersion)
    .maybeSingle();
  if (error) throw error;
  return Boolean(data);
}
