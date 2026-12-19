"use client";

import { useRouter } from "next/navigation";

import { useState } from "react";

import { useI18n } from "@/contexts/i18nContext";

import ButtonComponent from "./Button";

export async function handleManageBilling(
  redirect: (url: string) => void
): Promise<void> {
  try {
    // Auth via the httpOnly session cookie; no token is exposed to JS.
    const response = await fetch("/api/v1/payments/portal", { method: "POST" });

    if (!response.ok) {
      throw new Error("Failed to create billing portal session.");
    }

    const { url } = await response.json();
    redirect(url);
  } catch (error) {
    console.error("Error redirecting to billing portal:", error);
  }
}

export default function ManageBilling() {
  const router = useRouter();
  const [isLoading, setIsLoading] = useState(false);
  const { translate } = useI18n("components.manage-billing");

  return (
    <div className="flex justify-between items-center">
      <div>
        <h2 className="text-2xl font-semibold text-gray-800">
          {translate("title")}
        </h2>
      </div>
      <ButtonComponent
        onClick={async () => {
          setIsLoading(true);
          try {
            await handleManageBilling(router.push);
          } catch (error) {
            console.error(error);
          } finally {
            setIsLoading(false);
          }
        }}
        type="button"
        variant="outlined"
        isLoading={isLoading}
        size="small"
        className="text-indigo-600 hover:underline border border-indigo-600 rounded-sm px-4 py-2 md:w-1/6 w-2/4"
      >
        {translate("actions.proceed")}
      </ButtonComponent>
    </div>
  );
}
