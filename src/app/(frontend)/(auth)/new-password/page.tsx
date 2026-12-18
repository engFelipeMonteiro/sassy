"use client";

import { useSearchParams } from "next/navigation";

import { useEffect, useReducer } from "react";

import { NewPasswordBridge } from "@/bridges/new-password";
import BackLinkComponent from "@/components/v1/BackLink";
import ButtonComponent from "@/components/v1/Button";
import InputComponent from "@/components/v1/Input";
import PasswordStrengthIndicator from "@/components/v1/PasswordStrength";
import Spinner from "@/components/v1/Spinner";
import { MIN_PASSWORD_LENGTH } from "@/constants/auth";
import { useI18n } from "@/contexts/i18nContext";

const initialState = {
  isLoading: false,
  isExchanging: true,
  isSuccess: false,
  inputValue: {
    password: "",
    confirmPassword: "",
  },
  errors: {
    password: "",
    confirmPassword: "",
    general: "",
    token: "",
  },
};

export type NewPasswordStateType = typeof initialState;

export type NewPasswordAction =
  | { type: "SET_LOADING"; payload: boolean }
  | { type: "SET_EXCHANGING"; payload: boolean }
  | {
      type: "SET_INPUT_VALUE";
      payload: { password?: string; confirmPassword?: string };
    }
  | {
      type: "SET_ERRORS";
      payload: {
        password?: string;
        confirmPassword?: string;
        general?: string;
        token?: string;
      };
    }
  | { type: "SET_PASSWORD_CHANGED"; payload: boolean };

function reducer(state: NewPasswordStateType, action: NewPasswordAction) {
  switch (action.type) {
    case "SET_LOADING":
      return { ...state, isLoading: action.payload };
    case "SET_EXCHANGING":
      return { ...state, isExchanging: action.payload };
    case "SET_INPUT_VALUE":
      return {
        ...state,
        inputValue: { ...state.inputValue, ...action.payload },
      };
    case "SET_ERRORS":
      return { ...state, errors: { ...state.errors, ...action.payload } };
    case "SET_PASSWORD_CHANGED":
      return { ...state, isSuccess: action.payload };
    default:
      return state;
  }
}

export default function NewPassword() {
  const { translate } = useI18n("pages.new-password");
  const [state, dispatch] = useReducer(reducer, initialState);
  const searchParams = useSearchParams();

  useEffect(() => {
    const tokenHash = searchParams?.get("token_hash");
    const type = searchParams?.get("type");
    const code = searchParams?.get("code");

    if (!tokenHash && !code) {
      dispatch({
        type: "SET_ERRORS",
        payload: { token: translate("errors.missing-token") },
      });
      dispatch({ type: "SET_EXCHANGING", payload: false });
      return;
    }

    let cancelled = false;
    async function exchangeRecoveryToken() {
      try {
        const res = await fetch("/api/v1/auth/recovery/exchange", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            tokenHash ? { tokenHash, type } : { code }
          ),
        });
        const data = await res.json();
        if (!res.ok || !data?.response?.ok) {
          throw new Error(data?.error || translate("errors.missing-token"));
        }
        if (typeof window !== "undefined") {
          window.history.replaceState({}, "", window.location.pathname);
        }
      } catch (err) {
        if (!cancelled) {
          dispatch({
            type: "SET_ERRORS",
            payload: {
              token:
                err instanceof Error
                  ? err.message
                  : translate("errors.missing-token"),
            },
          });
        }
      } finally {
        if (!cancelled) {
          dispatch({ type: "SET_EXCHANGING", payload: false });
        }
      }
    }

    exchangeRecoveryToken();
    return () => {
      cancelled = true;
    };
  }, [searchParams, translate]);

  async function handleNewPassword() {
    try {
      dispatch({ type: "SET_LOADING", payload: true });
      dispatch({
        type: "SET_ERRORS",
        payload: { password: "", confirmPassword: "", general: "" },
      });

      const isPasswordValid = state.inputValue.password.length >= MIN_PASSWORD_LENGTH;
      const isPasswordsMatch =
        state.inputValue.password === state.inputValue.confirmPassword;

      if (!isPasswordValid || !isPasswordsMatch) {
        dispatch({
          type: "SET_ERRORS",
          payload: {
            password: isPasswordValid ? "" : translate("errors.password-valid"),
            confirmPassword: isPasswordsMatch
              ? ""
              : translate("errors.password-match"),
          },
        });
        return;
      }

      const newPasswordBridge = new NewPasswordBridge();
      const response = await newPasswordBridge.execute({
        password: state.inputValue.password,
      });

      if (response) {
        dispatch({ type: "SET_PASSWORD_CHANGED", payload: true });
      } else {
        dispatch({
          type: "SET_ERRORS",
          payload: { general: translate("errors.general") },
        });
      }
    } catch {
      dispatch({
        type: "SET_ERRORS",
        payload: { general: translate("errors.unexpected") },
      });
    } finally {
      dispatch({ type: "SET_LOADING", payload: false });
    }
  }

  return (
    <>
      {state.isExchanging ? (
        <Spinner />
      ) : state.errors.token ? (
        <>
          <BackLinkComponent
            href="/signin"
            label={translate("actions.signin")}
          />
          <div className="text-center text-red-500">
            <p>{state.errors.token}</p>
          </div>
        </>
      ) : state.isSuccess ? (
        <>
          <BackLinkComponent
            href="/signin"
            label={translate("actions.dashboard")}
          />
          <div className="text-center">
            <p className="text-lg text-gray-700">
              {translate("actions.success")}
            </p>
          </div>
        </>
      ) : (
        <>
          <h2 className="text-2xl font-semibold text-center text-gray-900">
            {translate("title")}
          </h2>
          <p className="text-center text-sm text-gray-600">
            {translate("description")}
          </p>
          <form
            className="mt-8 space-y-6"
            onSubmit={(e) => {
              e.preventDefault();
              handleNewPassword();
            }}
          >
            <div>
              <InputComponent
                type="password"
                name="password"
                label={translate("inputs.password")}
                placeholder=""
                value={state.inputValue.password}
                onChange={(e) =>
                  dispatch({
                    type: "SET_INPUT_VALUE",
                    payload: { password: e.target.value },
                  })
                }
              />
              <PasswordStrengthIndicator password={state.inputValue.password} />
              {state.errors.password && (
                <p className="text-sm text-red-500 mt-1">
                  {state.errors.password}
                </p>
              )}
            </div>

            <div>
              <InputComponent
                type="password"
                name="confirmPassword"
                label={translate("inputs.confirm-password")}
                placeholder=""
                value={state.inputValue.confirmPassword}
                onChange={(e) =>
                  dispatch({
                    type: "SET_INPUT_VALUE",
                    payload: { confirmPassword: e.target.value },
                  })
                }
              />
              {state.errors.confirmPassword && (
                <p className="text-sm text-red-500 mt-1">
                  {state.errors.confirmPassword}
                </p>
              )}
            </div>

            {state.errors.general && (
              <p className="text-sm text-red-500 text-center mt-1">
                {state.errors.general}
              </p>
            )}

            <ButtonComponent
              isLoading={state.isLoading}
              type="submit"
              className="w-full"
            >
              {translate("actions.submit")}
            </ButtonComponent>
          </form>
        </>
      )}
    </>
  );
}
