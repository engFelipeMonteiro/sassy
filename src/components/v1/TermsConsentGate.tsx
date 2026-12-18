"use client";

import { useRouter } from "next/navigation";

import { useState } from "react";

import ButtonComponent from "@/components/v1/Button";

export default function TermsConsentGate() {
  const router = useRouter();
  const [accepted, setAccepted] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleAccept() {
    if (!accepted) {
      setError("Please accept the Terms of Service and Privacy Policy to continue.");
      return;
    }

    setIsLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/v1/me/consent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accepted: true }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || "Could not record terms acceptance");
      }
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not record terms acceptance");
      setIsLoading(false);
    }
  }

  return (
    <main className="flex-1 flex items-center justify-center p-6 bg-gray-50">
      <div className="w-full max-w-md bg-white border border-gray-200 rounded-lg shadow-md p-6 space-y-4">
        <h2 className="text-xl font-semibold text-gray-900">
          Terms of Service &amp; Privacy Policy
        </h2>
        <p className="text-sm text-gray-600">
          Before accessing your workspace, please review and accept our current{" "}
          <a
            href="/terms-and-privacy"
            target="_blank"
            rel="noopener noreferrer"
            className="text-indigo-600 underline hover:text-indigo-800"
          >
            Terms of Service and Privacy Policy
          </a>
          .
        </p>
        <label className="flex items-start gap-2 text-sm text-gray-700 cursor-pointer">
          <input
            type="checkbox"
            checked={accepted}
            onChange={(e) => setAccepted(e.target.checked)}
            className="mt-1 h-4 w-4 text-indigo-600 border-gray-300 rounded-sm"
          />
          <span>I have read and accept the Terms of Service and Privacy Policy.</span>
        </label>
        {error && <p className="text-sm text-red-600">{error}</p>}
        <ButtonComponent
          type="button"
          onClick={handleAccept}
          isLoading={isLoading}
          className="w-full"
        >
          Accept and Continue
        </ButtonComponent>
      </div>
    </main>
  );
}
