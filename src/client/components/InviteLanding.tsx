import { useEffect, useState } from "react";
import { Moon, PaperPlaneTilt, Sun } from "@phosphor-icons/react";
import { api as defaultApi } from "../api/client.js";
import type { SignInMethods } from "../api/client.js";
import {
  AUTH_ERROR_COPY,
  readAuthError,
  stripAuthError,
  type AuthErrorCode,
} from "../lib/auth-error.js";
import {
  INVITE_PATH,
  PENDING_INVITE_KEY,
  PENDING_INVITE_TTL_MS,
  clearPendingInvite,
  takeInviteToken,
} from "../lib/invite-token.js";
import { applyTheme, useTheme } from "../lib/theme.js";
import { usePageTitle } from "../lib/usePageTitle.js";
import { AuthErrorBanner, SignInScreen } from "./auth/SignInScreen.js";

export {
  INVITE_PATH,
  PENDING_INVITE_KEY,
  PENDING_INVITE_TTL_MS,
  clearPendingInvite,
  takeInviteToken,
};

/**
 * The /invite page (#85). Rendered outside the signed-in app: whoever opens an
 * invite is usually not signed in yet. It offers every sign-in method the
 * deployment has -- Google, passkeys, email link & code, or email + password --
 * each carrying the invite. Nothing is sent until the person chooses to
 * continue.
 */
export function InviteLanding({
  token,
  initialAuthError,
  api = defaultApi,
  navigate = (url: string) => window.location.assign(url),
}: {
  token: string | null;
  initialAuthError?: AuthErrorCode | null;
  api?: Pick<typeof defaultApi, "auth">;
  navigate?: (url: string) => void;
}) {
  const [authError] = useState<AuthErrorCode | null>(() =>
    initialAuthError !== undefined ? initialAuthError : readAuthError(),
  );
  const activeToken = authError === "invite_invalid" ? null : token;
  const [methods, setMethods] = useState<SignInMethods | null>(null);
  const themeId = useTheme();
  const nextTheme = themeId === "dark" ? "light" : "dark";

  useEffect(() => {
    stripAuthError();
    if (authError === "invite_invalid") {
      clearPendingInvite();
    }
  }, [authError]);

  useEffect(() => {
    if (!activeToken) return;
    let cancelled = false;
    // An older server has no /auth/methods: fall back to what it always
    // offered, Google.
    const fallback: SignInMethods = { google: true, password: false };
    (api.auth.methods ? api.auth.methods() : Promise.resolve(fallback)).then(
      (m) => !cancelled && setMethods(m.google || m.password ? m : fallback),
      () => !cancelled && setMethods(fallback),
    );
    return () => {
      cancelled = true;
    };
  }, [api, activeToken]);

  usePageTitle(
    activeToken
      ? "Accept invite"
      : authError
        ? AUTH_ERROR_COPY[authError].title
        : "Invite link incomplete",
  );

  if (!activeToken && authError) {
    return (
      <div className="auth-page">
        <header className="top-nav auth-topbar">
          <span className="nav-brand auth-brand">
            <PaperPlaneTilt size={20} color="var(--color-accent)" aria-hidden="true" />
            <span>Travel HQ</span>
          </span>
          <button
            type="button"
            className="btn btn-secondary btn-icon"
            aria-label={`Switch to ${nextTheme} mode`}
            onClick={() => applyTheme(nextTheme)}
          >
            {themeId === "dark" ? <Sun size={16} /> : <Moon size={16} />}
          </button>
        </header>
        <main className="auth-main">
          <div className="auth-column">
            <section className="card auth-card" aria-labelledby="invite-error-h">
              <h1 id="invite-error-h" className="auth-card-title">
                {AUTH_ERROR_COPY[authError].title}
              </h1>
              <AuthErrorBanner code={authError} />
              {authError !== "invite_invalid" && (
                <p className="text-muted auth-sub">
                  Reopen your invite link in this browser to try again with the invited account.
                </p>
              )}
              <a
                className="btn btn-primary auth-wide"
                href="/"
                onClick={(e) => {
                  e.preventDefault();
                  clearPendingInvite();
                  navigate("/");
                }}
              >
                Back to standard sign-in
              </a>
            </section>
          </div>
        </main>
      </div>
    );
  }

  if (!activeToken) {
    return (
      <main className="auth-gate">
        <h1 className="heading-banner">Invite link incomplete</h1>
        <p className="text-muted">
          This invite link is missing its code. Open the link exactly as it was sent to you, or ask
          for a new one.
        </p>
      </main>
    );
  }
  if (!methods) return null;

  return (
    <SignInScreen
      methods={methods}
      next="/"
      initialView={authError ? "signin" : methods.password ? "signup" : "signin"}
      invite={activeToken}
      authError={authError}
      onDismissInvite={() => {
        clearPendingInvite();
        navigate("/");
      }}
      api={api}
      navigate={navigate}
      intro={
        <div className="auth-intro">
          <h1 className="auth-card-title">You've been invited to Travel HQ</h1>
          <p className="text-muted">
            {methods.password
              ? "Create an account, or sign in, with the email address this invite was sent to."
              : "Sign in with the Google account this invite was sent to."}
          </p>
        </div>
      }
    />
  );
}
