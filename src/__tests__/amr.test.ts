import { hasRecentRecoveryAmr } from "@/libs/server/amr";

describe("hasRecentRecoveryAmr (SEC-AUTH-02 / SEC-AUTH-04)", () => {
  const now = 1_750_000_000;

  it("accepts recovery or otp AMR entries within 10 minutes", () => {
    expect(
      hasRecentRecoveryAmr({ amr: [{ method: "recovery", timestamp: now - 120 }] }, now)
    ).toBe(true);
    expect(
      hasRecentRecoveryAmr({ amr: [{ method: "otp", timestamp: now - 600 }] }, now)
    ).toBe(true);
  });

  it("rejects expired recovery, password-only, or malformed AMR claims", () => {
    expect(
      hasRecentRecoveryAmr({ amr: [{ method: "recovery", timestamp: now - 601 }] }, now)
    ).toBe(false);
    expect(
      hasRecentRecoveryAmr({ amr: [{ method: "password", timestamp: now - 10 }] }, now)
    ).toBe(false);
    expect(hasRecentRecoveryAmr({}, now)).toBe(false);
    expect(hasRecentRecoveryAmr(null, now)).toBe(false);
  });
});
