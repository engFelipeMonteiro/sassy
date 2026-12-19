"use client";

import { useRouter } from "next/navigation";

import { useState } from "react";

import ButtonComponent from "./Button";

type Props = {
  status: "available" | "active" | "used";
  trialEndsAt: string | null;
};

/** Activates the 7-day trial by validating the company's CNPJ. */
export default function TrialActivation({ status, trialEndsAt }: Props) {
  const router = useRouter();
  const [cnpj, setCnpj] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);

  if (status === "active" && trialEndsAt) {
    return (
      <p className="text-gray-700">
        Free trial active until {new Date(trialEndsAt).toLocaleDateString()}.
      </p>
    );
  }

  if (status === "used") {
    return <p className="text-gray-700">Your trial has ended. Choose a plan below to continue.</p>;
  }

  async function activate() {
    setIsLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/v1/orgs/trial", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cnpj }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "Could not activate trial");
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not activate trial");
    } finally {
      setIsLoading(false);
    }
  }

  return (
    <div className="space-y-2">
      <h3 className="text-lg font-semibold text-gray-800">Start your 7-day free trial</h3>
      <p className="text-sm text-gray-600">Enter your company&apos;s CNPJ. One trial per CNPJ.</p>
      <div className="flex gap-2">
        <input
          type="text"
          inputMode="text"
          autoCapitalize="characters"
          value={cnpj}
          onChange={(e) => setCnpj(e.target.value)}
          placeholder="00.000.000/0000-00"
          className="block w-full px-3 py-2 border border-gray-300 rounded-md sm:text-sm"
        />
        <ButtonComponent type="button" onClick={activate} isLoading={isLoading} size="small">
          Activate
        </ButtonComponent>
      </div>
      {error && <p className="text-sm text-red-600">{error}</p>}
    </div>
  );
}
