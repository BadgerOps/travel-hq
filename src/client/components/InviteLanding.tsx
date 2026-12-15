import { useEffect, useState, type ReactNode } from "react";
import { Moon, PaperPlaneTilt, Sun } from "@phosphor-icons/react";
import { ApiError, api as defaultApi, setActiveHousehold } from "../api/client.js";
import type { SignInMethods } from "../api/client.js";
import type { AccountInvitePreview, Role } from "../api/types.js";
import {
  AUTH_ERROR_COPY,
  readAuthError,
  stripAuthError,
  type AuthErrorCode,
} from "../lib/auth-error.js";
import { errorMessage } from "../lib/errors.js";
import {
  clearPendingInvite,
  INVITE_PATH,
  PENDING_INVITE_KEY,
  PENDING_INVITE_TTL_MS,
  takeInviteToken,
} from "../lib/invite-token.js";
import { applyTheme, useTheme } from "../lib/theme.js";
import { usePageTitle } from "../lib/usePageTitle.js";
import { LoadingState } from "./StatusMessage.js";
import { AuthErrorBanner, SignInScreen } from "./auth/SignInScreen.js";
import "./auth/auth.css";

export {
  clearPendingInvite,
  INVITE_PATH,
  PENDING_INVITE_KEY,
  PENDING_INVITE_TTL_MS,
  takeInviteToken,
};

type InviteApi = Pick<typeof defaultApi, "auth"> & Partial<Pick<typeof defaultApi, "account">>;

type InviteViewState =
  | { kind: "loading" }
  | { kind: "preview"; preview: AccountInvitePreview }
  | { kind: "mismatch"; signedInEmail: string | null }
  | { kind: "invalid" }
  | { kind: "error"; message: string }
  | { kind: "signed_out"; methods: SignInMethods };

const FALLBACK_METHODS: SignInMethods = { google: true, password: false };

function normalizeMethods(m: SignInMethods | undefined): SignInMethods | null {
  if (!m) return null;
  return m.google || m.password ? m : FALLBACK_METHODS;
}

async function resolveSignedOutMethods(
  api: InviteApi,
  fromError?: SignInMethods,
): Promise<SignInMethods> {
  const resolved = normalizeMethods(fromError);
  if (resolved) return resolved;
  try {
    const m = api.auth.methods ? await api.auth.methods() : FALLBACK_METHODS;
    return normalizeMethods(m) ?? FALLBACK_METHODS;
  } catch {
    return FALLBACK_METHODS;
  }
}

function roleLabel(role: Role): string {
  switch (role) {
    case "owner":
      return "Owner";
    case "admin":
      return "Admin";
    case "viewer":
      return "Viewer";
  }
}

function articleForRole(role: Role): "an" | "a" {
  return role === "owner" || role === "admin" ? "an" : "a";
}

function InviteChrome({
  signedInEmail,
  showThemeToggle = true,
  children,
}: {
  signedInEmail?: string | null;
  showThemeToggle?: boolean;
  children: ReactNode;
}) {
  const themeId = useTheme();
  const nextTheme = themeId === "dark" ? "light" : "dark";
  return (
    <div className="auth-page">
      <header className="top-nav auth-topbar">
        <a className="nav-brand auth-brand" href="/">
          <PaperPlaneTilt size={20} color="var(--color-accent)" aria-hidden="true" />
          <span>Travel HQ</span>
        </a>
        {signedInEmail && (
          <span className="invite-signed-in-as">
            Signed in as <strong>{signedInEmail}</strong>
          </span>
        )}
        {showThemeToggle && (
          <button
            type="button"
            className="btn btn-secondary btn-icon"
            aria-label={`Switch to ${nextTheme} mode`}
            onClick={() => applyTheme(nextTheme)}
          >
            {themeId === "dark" ? <Sun size={16} /> : <Moon size={16} />}
          </button>
        )}
      </header>
      <main className="auth-main">
        <div className="auth-column invite-column">{children}</div>
      </main>
    </div>
  );
}

/**
 * The /invite page (#85). Session-aware: checks whether the visitor is already
 * signed in via `/api/account/invites/preview` before rendering signed-out auth
 * screens. Signed-in matching users accept in one click; mismatched users can
 * sign out and switch accounts without losing their tab-scoped invite token;
 * signed-out users see sign-in first (passkey, Google, password, email code)
 * alongside a clear Create an account option, with inline OIDC error recovery
 * when redirected back from `/auth/google/callback?auth_error=...`.
 */
export function InviteLanding({
  token,
  initialAuthError,
  api = defaultApi,
  navigate = (url: string) => window.location.assign(url),
}: {
  token: string | null;
  initialAuthError?: AuthErrorCode | null;
  api?: InviteApi;
  navigate?: (url: string) => void;
}) {
  const [authError] = useState<AuthErrorCode | null>(() =>
    initialAuthError !== undefined ? initialAuthError : readAuthError(),
  );
  const activeToken = authError === "invite_invalid" ? null : token;
  const [state, setState] = useState<InviteViewState>({ kind: "loading" });
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    stripAuthError();
    if (authError === "invite_invalid") {
      clearPendingInvite();
    }
  }, [authError]);

  useEffect(() => {
    if (!activeToken || attempt < 0) return;
    let cancelled = false;
    setState({ kind: "loading" });
    setActionError(null);

    void (async () => {
      const previewInvite = api.account?.invites?.preview;
      if (!previewInvite) {
        const methods = await resolveSignedOutMethods(api);
        if (!cancelled) setState({ kind: "signed_out", methods });
        return;
      }
      try {
        const preview = await previewInvite(activeToken);
        if (!cancelled) setState({ kind: "preview", preview });
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 401) {
          const methods = await resolveSignedOutMethods(api, err.signInMethods);
          if (!cancelled) setState({ kind: "signed_out", methods });
          return;
        }
        if (err instanceof ApiError && err.status === 403 && err.code === "email_mismatch") {
          setState({ kind: "mismatch", signedInEmail: null });
          if (api.account?.signInMethods) {
            api.account.signInMethods().then(
              (info) => {
                if (!cancelled) {
                  setState((prev) =>
                    prev.kind === "mismatch"
                      ? { kind: "mismatch", signedInEmail: info.email }
                      : prev,
                  );
                }
              },
              () => {
                // Keep generic mismatch message if sign-in-methods lookup fails.
              },
            );
          }
          return;
        }
        if (err instanceof ApiError && err.status === 404) {
          clearPendingInvite();
          setState({ kind: "invalid" });
          return;
        }
        setState({ kind: "error", message: errorMessage(err) });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [api, activeToken, attempt]);

  const pageTitle = !activeToken
    ? authError
      ? AUTH_ERROR_COPY[authError].title
      : "Invite link incomplete"
    : state.kind === "preview"
      ? state.preview.kind === "join_household"
        ? `Join ${state.preview.householdName ?? "household"}`
        : "Create household"
      : state.kind === "mismatch"
        ? "Switch account"
        : state.kind === "invalid"
          ? "Invite link no longer valid"
          : "Accept invite";
  usePageTitle(pageTitle);

  async function acceptInvite() {
    if (!activeToken || !api.account?.invites?.redeem) return;
    setBusy(true);
    setActionError(null);
    try {
      const { householdId } = await api.account.invites.redeem(activeToken);
      setActiveHousehold(householdId);
      clearPendingInvite();
      navigate("/");
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        clearPendingInvite();
        setState({ kind: "invalid" });
      } else if (err instanceof ApiError && err.status === 403 && err.code === "email_mismatch") {
        setState({ kind: "mismatch", signedInEmail: null });
      } else {
        setActionError(err instanceof ApiError && err.detail ? err.detail : errorMessage(err));
      }
      setBusy(false);
    }
  }

  async function switchAccount() {
    setBusy(true);
    setActionError(null);
    try {
      if (api.auth.logout) {
        await api.auth.logout();
      }
      setActiveHousehold(null);
      // Keep the tab-scoped invite token intact in sessionStorage so the user
      // can immediately sign in with the invited account.
      setBusy(false);
      const methods = await resolveSignedOutMethods(api);
      setState({ kind: "signed_out", methods });
    } catch (err) {
      setActionError(
        err instanceof ApiError && err.status === 404
          ? "Sign out of your current account, then reopen this invite link."
          : errorMessage(err),
      );
      setBusy(false);
    }
  }

  if (!activeToken && authError) {
    return (
      <InviteChrome>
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
      </InviteChrome>
    );
  }

  if (!activeToken) {
    return (
      <InviteChrome showThemeToggle={false}>
        <section className="card auth-card" aria-labelledby="invite-missing-h">
          <h1 id="invite-missing-h" className="auth-card-title">
            Invite link incomplete
          </h1>
          <p className="text-muted auth-sub">
            This invite link is missing its code or has expired in this tab. Open the full invite
            link as it was sent to you, or ask the sender for a new one.
          </p>
          <a className="btn btn-primary auth-wide" href="/">
            Go to Sign in
          </a>
        </section>
      </InviteChrome>
    );
  }

  if (state.kind === "loading") {
    return (
      <InviteChrome>
        <section className="card auth-card invite-loading-card">
          <LoadingState label="Checking invite…" />
        </section>
      </InviteChrome>
    );
  }

  if (state.kind === "invalid") {
    return (
      <InviteChrome>
        <section className="card auth-card" aria-labelledby="invite-invalid-h">
          <h1 id="invite-invalid-h" className="auth-card-title">
            This invite link is no longer valid
          </h1>
          <p className="text-muted auth-sub">
            It may have expired, been revoked, or already been used. Ask whoever sent it for a new
            link.
          </p>
          <a className="btn btn-primary auth-wide" href="/">
            Go to Travel HQ
          </a>
        </section>
      </InviteChrome>
    );
  }

  if (state.kind === "error") {
    return (
      <InviteChrome>
        <section className="card auth-card" aria-labelledby="invite-error-h">
          <h1 id="invite-error-h" className="auth-card-title">
            Couldn't check your invite
          </h1>
          <p className="auth-alert" role="alert">
            {state.message}
          </p>
          <div className="invite-actions">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setAttempt((n) => n + 1)}
            >
              Try again
            </button>
            <a className="btn btn-secondary" href="/">
              Go to Travel HQ
            </a>
          </div>
        </section>
      </InviteChrome>
    );
  }

  if (state.kind === "mismatch") {
    return (
      <InviteChrome signedInEmail={state.signedInEmail}>
        <section className="card auth-card" aria-labelledby="invite-mismatch-h">
          <h1 id="invite-mismatch-h" className="auth-card-title">
            Wrong account for this invite
          </h1>
          <p className="text-muted auth-sub">
            You're currently signed in
            {state.signedInEmail ? (
              <>
                {" "}
                as <strong>{state.signedInEmail}</strong>
              </>
            ) : (
              " with a different account"
            )}
            , but this invite was sent to another email address. Sign out to switch accounts — your
            invite will stay ready in this tab.
          </p>
          <div className="invite-actions">
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => void switchAccount()}
            >
              {busy ? "Signing out…" : "Sign out and switch account"}
            </button>
            <a className="btn btn-secondary" href="/">
              Not now
            </a>
          </div>
          {actionError && (
            <p className="auth-alert" role="alert">
              {actionError}
            </p>
          )}
        </section>
      </InviteChrome>
    );
  }

  if (state.kind === "preview") {
    const { preview } = state;
    const targetName = preview.householdName ?? "this household";
    const heading =
      preview.kind === "join_household"
        ? `Join ${targetName}`
        : preview.householdName
          ? `Create ${preview.householdName}`
          : "Create your household";

    return (
      <InviteChrome signedInEmail={preview.email}>
        <section className="card auth-card" aria-labelledby="invite-preview-h">
          <h1 id="invite-preview-h" className="auth-card-title">
            {heading}
          </h1>
          <p className="text-muted auth-sub">
            {preview.kind === "join_household" ? (
              <>
                {preview.inviterName ? `${preview.inviterName} invited ` : "You were invited "}
                <strong>{preview.email}</strong> to join {targetName} as{" "}
                {articleForRole(preview.role)} {roleLabel(preview.role)}. Your personal trips and
                cards stay private unless you share them.
              </>
            ) : (
              <>
                {preview.inviterName ? `${preview.inviterName} invited ` : "You were invited "}
                <strong>{preview.email}</strong> to create{" "}
                {preview.householdName
                  ? `the household ${preview.householdName}`
                  : "a new household"}{" "}
                on Travel HQ. Your existing households stay separate.
              </>
            )}
          </p>
          <div className="invite-actions">
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => void acceptInvite()}
            >
              {busy
                ? preview.kind === "join_household"
                  ? `Joining ${targetName}…`
                  : "Creating household…"
                : "Accept invite"}
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busy}
              onClick={() => {
                clearPendingInvite();
                navigate("/");
              }}
            >
              Not now
            </button>
          </div>
          {actionError && (
            <p className="auth-alert" role="alert">
              {actionError}
            </p>
          )}
          <div className="invite-switch-footer">
            <span>Not {preview.email}?</span>
            <button
              type="button"
              className="auth-link"
              disabled={busy}
              onClick={() => void switchAccount()}
            >
              Sign out and switch account
            </button>
          </div>
        </section>
      </InviteChrome>
    );
  }

  return (
    <SignInScreen
      methods={state.methods}
      next="/"
      initialView="signin"
      invite={activeToken}
      authError={authError}
      onDismissInvite={() => {
        clearPendingInvite();
        navigate("/");
      }}
      api={api}
      navigate={(url) => {
        if (url.startsWith("/")) {
          clearPendingInvite();
        }
        navigate(url);
      }}
      intro={
        <div className="auth-intro">
          <h1 className="auth-card-title">You've been invited to Travel HQ</h1>
          <p className="text-muted">
            {state.methods.password
              ? "Sign in with your existing account, or create a new account with the email address this invite was sent to."
              : "Sign in with the Google account this invite was sent to."}
          </p>
        </div>
      }
    />
  );
}
