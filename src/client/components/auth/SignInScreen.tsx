import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  Check,
  EnvelopeSimple,
  Eye,
  EyeSlash,
  Fingerprint,
  GoogleLogo,
  Info,
  LockSimple,
  Moon,
  PaperPlaneTilt,
  Sparkle,
  Sun,
} from "@phosphor-icons/react";
import { ApiError, api as defaultApi } from "../../api/client.js";
import type { SignInMethods } from "../../api/client.js";
import { applyTheme, useTheme } from "../../lib/theme.js";
import {
  AUTH_ERROR_COPY,
  CONTACT_EMAIL,
  readAuthError,
  stripAuthError,
  type AuthErrorCode,
} from "../../lib/auth-error.js";
import { subscribeSignedIn } from "../../lib/auth-sync.js";
import { errorMessage } from "../../lib/errors.js";
import { clearPendingInvite } from "../../lib/invite-token.js";
import { TRIP_INVITE_PATH } from "../../lib/trip-invite-token.js";
import {
  passkeyErrorMessage,
  startPasskeyAuthentication,
  supportsConditionalPasskeys,
  supportsPasskeys,
} from "../../lib/webauthn.js";
import "./auth.css";

/**
 * Travel HQ's own sign-in screens: Google, passkeys (Face ID / Touch ID /
 * security keys + Conditional UI autofill), one-time email magic link & 6-digit
 * OTP, and email + password. Rendered by AuthGate when signed out, and by the
 * /invite page with the invite's token.
 *
 * Every successful step answers `{ next }` and the browser does a full
 * navigation there, so the app boots fresh with the new session cookie.
 */
export type AuthView = "signin" | "signup" | "verify" | "email-code" | "forgot" | "reset";

export const SIGNUP_PATH = "/signup";
export const FORGOT_PASSWORD_PATH = "/forgot-password";
const AUTH_PATHS = new Set([SIGNUP_PATH, FORGOT_PASSWORD_PATH, "/signin"]);
export const MIN_PASSWORD_CHARS = 12;
export const INTERACTIVE_DEMO_URL = "https://thetravelhq.app/demo.html";

/** Which screen a signed-out visitor lands on, from the address they opened. */
export function initialAuthView(pathname: string): AuthView {
  if (pathname === SIGNUP_PATH) return "signup";
  if (pathname === FORGOT_PASSWORD_PATH) return "forgot";
  return "signin";
}

/** Where to go after signing in: back to the page that needed it, never to an auth screen. */
export function returnPath(
  loc: Pick<Location, "pathname" | "search" | "hash"> = window.location,
): string {
  if (AUTH_PATHS.has(loc.pathname)) return "/";
  const params = new URLSearchParams(loc.search);
  params.delete("auth_error");
  const search = params.toString();
  return `${loc.pathname}${search ? `?${search}` : ""}${loc.hash}`;
}

export function signInHref(next: string): string {
  return `/auth/google/start?next=${encodeURIComponent(next)}`;
}

type AuthApi = Pick<typeof defaultApi, "auth">;

export function SignInScreen({
  methods,
  next,
  initialView = "signin",
  invite,
  authError: authErrorProp,
  onDismissInvite,
  intro,
  api = defaultApi,
  navigate = (url: string) => window.location.assign(url),
  reload = () => window.location.reload(),
}: {
  methods: SignInMethods;
  next: string;
  initialView?: AuthView;
  /** An invite token from /invite#<token>: applied by whichever method is used. */
  invite?: string;
  /** Coarse OIDC callback error code passed by InviteLanding, or read from `?auth_error=` on mount. */
  authError?: AuthErrorCode | null;
  /** Called when the user leaves the invite flow for standard sign-in. */
  onDismissInvite?: () => void;
  /** Shown above the card, e.g. "You've been invited". */
  intro?: ReactNode;
  api?: AuthApi;
  navigate?: (url: string) => void;
  reload?: () => void;
}) {
  const passwordOn = methods.password;
  const emailCodeOn = methods.emailCode ?? methods.password;
  const passkeyOn = (methods.passkey ?? (methods.google || methods.password)) && supportsPasskeys();
  const selfServeSignupEnabled = Boolean(invite) || methods.signupMode !== "invite_only";
  const resolvedInitialView: AuthView = !passwordOn
    ? "signin"
    : initialView === "signup" && !selfServeSignupEnabled
      ? "signin"
      : initialView;
  const [view, setView] = useState<AuthView>(resolvedInitialView);
  const [email, setEmail] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [urlAuthError] = useState<AuthErrorCode | null>(() =>
    authErrorProp !== undefined ? authErrorProp : readAuthError(),
  );
  const authError = authErrorProp !== undefined ? authErrorProp : urlAuthError;
  const [passkeyError, setPasskeyError] = useState<string | null>(null);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const conditionalAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (authErrorProp === undefined) {
      stripAuthError();
    }
  }, [authErrorProp]);

  function finishSignIn(url: string) {
    clearPendingInvite();
    navigate(url);
  }

  function dismissInvite() {
    clearPendingInvite();
    if (onDismissInvite) onDismissInvite();
    else navigate("/");
  }

  const activeView: AuthView =
    !selfServeSignupEnabled && (view === "signup" || view === "verify") ? "signin" : view;

  function go(nextView: AuthView, message: string | null = null) {
    if (!selfServeSignupEnabled && (nextView === "signup" || nextView === "verify")) {
      return;
    }
    setNotice(message);
    setPasskeyError(null);
    setView(nextView);
  }

  // When a signed-out visitor on /trip-invite finishes a one-click magic link
  // in another tab, reload this original tab so it immediately picks up its
  // tab-scoped sessionStorage trip invite token.
  useEffect(() => {
    const onTripInvite =
      next === TRIP_INVITE_PATH ||
      (typeof window !== "undefined" && window.location.pathname === TRIP_INVITE_PATH);
    if (!onTripInvite) return;
    return subscribeSignedIn(() => {
      reload();
    });
  }, [next, reload]);

  // Silent Conditional UI passkey autofill when on the sign-in screen:
  // browsers that support it surface the user's saved passkey right in the
  // email input's autofill sheet without popping up a modal.
  useEffect(() => {
    if (!passkeyOn || view !== "signin" || !api.auth.passkeyOptions || !api.auth.verifyPasskey) {
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    conditionalAbortRef.current = controller;

    void (async () => {
      if (!(await supportsConditionalPasskeys()) || cancelled) return;
      let challengeId: string;
      let credential: Awaited<ReturnType<typeof startPasskeyAuthentication>>;
      try {
        const issued = await api.auth.passkeyOptions({
          ...(invite ? { invite } : {}),
        });
        if (cancelled) return;
        challengeId = issued.challengeId;
        credential = await startPasskeyAuthentication(issued.options, {
          conditional: true,
          signal: controller.signal,
        });
      } catch {
        // Conditional prompts are purely opportunistic; ignore AbortError,
        // NotAllowedError, and options failures before the user chooses a passkey.
        return;
      }
      if (cancelled) return;
      setPasskeyBusy(true);
      setPasskeyError(null);
      try {
        const result = await api.auth.verifyPasskey({ challengeId, credential, next });
        if (!cancelled) {
          clearPendingInvite();
          navigate(result.next);
        }
      } catch (err) {
        if (!cancelled) {
          setPasskeyError(failure(err));
          setPasskeyBusy(false);
        }
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
      if (conditionalAbortRef.current === controller) conditionalAbortRef.current = null;
    };
  }, [api, invite, navigate, next, passkeyOn, view]);

  async function signInWithPasskey() {
    if (!api.auth.passkeyOptions || !api.auth.verifyPasskey) return;
    // Cancel any pending conditional request before starting a modal ceremony.
    conditionalAbortRef.current?.abort();
    conditionalAbortRef.current = null;
    setPasskeyBusy(true);
    setPasskeyError(null);
    try {
      const { challengeId, options } = await api.auth.passkeyOptions({
        ...(invite ? { invite } : {}),
      });
      const credential = await startPasskeyAuthentication(options);
      const result = await api.auth.verifyPasskey({ challengeId, credential, next });
      finishSignIn(result.next);
    } catch (err) {
      const friendly = passkeyErrorMessage(err);
      if (friendly) setPasskeyError(friendly);
      else if (err instanceof DOMException && err.name === "AbortError") {
        // User aborted silently.
      } else {
        setPasskeyError(failure(err));
      }
      setPasskeyBusy(false);
    }
  }

  const google = methods.google ? (
    <GoogleButton
      label={activeView === "signup" ? "Sign up with Google" : "Continue with Google"}
      next={next}
      invite={invite}
      api={api}
      navigate={navigate}
    />
  ) : null;

  const passkeyButton =
    passkeyOn && activeView === "signin" ? (
      <button
        type="button"
        className="btn btn-secondary auth-wide"
        disabled={passkeyBusy}
        onClick={() => void signInWithPasskey()}
      >
        <Fingerprint size={18} weight="bold" aria-hidden="true" />
        {passkeyBusy ? "Waiting for passkey…" : "Sign in with a passkey"}
      </button>
    ) : null;

  const showHero = activeView === "signin" && !intro;
  const cardHeadingIsH1 = !showHero && !intro;

  let card: ReactNode;
  switch (activeView) {
    case "signin":
      card = (
        <SignInCard
          google={google}
          passkeyButton={passkeyButton}
          passkeyError={passkeyError}
          authError={authError}
          passwordOn={passwordOn}
          emailCodeOn={emailCodeOn}
          passkeyOn={passkeyOn}
          selfServeSignupEnabled={selfServeSignupEnabled}
          headingIsH1={cardHeadingIsH1}
          email={email}
          setEmail={setEmail}
          invite={invite}
          onDismissInvite={dismissInvite}
          next={next}
          notice={notice}
          api={api}
          navigate={finishSignIn}
          go={go}
        />
      );
      break;
    case "signup":
      card = (
        <SignUpCard
          google={google}
          authError={authError}
          emailCodeOn={emailCodeOn}
          headingIsH1={cardHeadingIsH1}
          email={email}
          setEmail={setEmail}
          invite={invite}
          onDismissInvite={dismissInvite}
          next={next}
          api={api}
          go={go}
        />
      );
      break;
    case "verify":
      card = (
        <CodeVerifyCard
          key="verify"
          headingId="auth-verify-h"
          headingIsH1={cardHeadingIsH1}
          email={email}
          notice={notice}
          inboxMessage="If this address can sign up, we sent a 6-digit code to"
          codeLabel="Verification code"
          submitLabel="Verify and continue"
          submittingLabel="Verifying…"
          resendLabel="Resend code"
          resentMessage="We sent a new code. Use the newest email."
          backLabel="Change email"
          backView="signup"
          altAction={{
            prompt: "Already have an account?",
            label: "Sign in instead",
            view: "signin",
          }}
          footnote="Next: you join the household from your invite, or create one if this Travel HQ allows it."
          onVerify={(code) => api.auth.verifySignup({ email, code, next })}
          onResend={() => api.auth.resendSignup(email)}
          navigate={finishSignIn}
          go={go}
        />
      );
      break;
    case "email-code":
      card = (
        <CodeVerifyCard
          key="email-code"
          headingId="auth-email-code-h"
          headingIsH1={cardHeadingIsH1}
          email={email}
          notice={notice}
          inboxMessage="If this address can sign in, we sent a one-click sign-in link and a 6-digit code to"
          codeLabel="Sign-in code"
          submitLabel="Sign in with code"
          submittingLabel="Signing in…"
          resendLabel="Resend link & code"
          resentMessage="We sent a fresh link and code. Use the newest email."
          backLabel="Back to sign in"
          backView="signin"
          footnote={
            next === TRIP_INVITE_PATH
              ? "Entering the 6-digit code in this tab accepts your trip invite right away. You can also click the link in your email."
              : "You can either click the button in your email or type the 6-digit code here — both work once."
          }
          onVerify={(code) => api.auth.verifyEmailCode({ email, code, next })}
          onResend={() => api.auth.startEmailCode({ email, next, ...(invite ? { invite } : {}) })}
          navigate={finishSignIn}
          go={go}
        />
      );
      break;
    case "forgot":
      card = (
        <ForgotCard
          headingIsH1={cardHeadingIsH1}
          email={email}
          setEmail={setEmail}
          invite={invite}
          api={api}
          go={go}
        />
      );
      break;
    case "reset":
      card = (
        <ResetCard
          headingIsH1={cardHeadingIsH1}
          email={email}
          invite={invite}
          next={next}
          notice={notice}
          api={api}
          navigate={finishSignIn}
          go={go}
        />
      );
      break;
  }

  return (
    <div className="auth-page">
      <AuthHeader
        passwordOn={passwordOn}
        canSignUp={selfServeSignupEnabled}
        view={activeView}
        go={go}
      />
      <main className={showHero ? "auth-main auth-main--hero" : "auth-main"}>
        {showHero && (
          <AuthHero passwordOn={passwordOn} emailCodeOn={emailCodeOn} passkeyOn={passkeyOn} />
        )}
        <div className="auth-column">
          {intro}
          {card}
        </div>
      </main>
    </div>
  );
}

// ------------------------------------------------------------------ chrome

function CardHeading({ id, asH1, children }: { id: string; asH1: boolean; children: ReactNode }) {
  return asH1 ? (
    <h1 id={id} className="auth-card-title">
      {children}
    </h1>
  ) : (
    <h2 id={id} className="auth-card-title">
      {children}
    </h2>
  );
}

function AuthHeader({
  passwordOn,
  canSignUp,
  view,
  go,
}: {
  passwordOn: boolean;
  canSignUp: boolean;
  view: AuthView;
  go: (v: AuthView) => void;
}) {
  const themeId = useTheme();
  const nextTheme = themeId === "dark" ? "light" : "dark";
  return (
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
      {passwordOn && (
        <nav className="auth-header-nav" aria-label="Account">
          <button
            type="button"
            className="btn btn-ghost"
            aria-pressed={view === "signin" || view === "email-code"}
            onClick={() => go("signin")}
          >
            Sign in
          </button>
          {canSignUp && (
            <button
              type="button"
              className="btn btn-primary"
              aria-pressed={view === "signup" || view === "verify"}
              onClick={() => go("signup")}
            >
              Sign up
            </button>
          )}
        </nav>
      )}
    </header>
  );
}

function AuthHero({
  passwordOn,
  emailCodeOn,
  passkeyOn,
}: {
  passwordOn: boolean;
  emailCodeOn: boolean;
  passkeyOn: boolean;
}) {
  const signInPoint = passwordOn
    ? emailCodeOn
      ? passkeyOn
        ? "Sign in with a passkey, one-time email link, Google, or a password"
        : "Sign in with Google, a one-time email link, or your password"
      : passkeyOn
        ? "Sign in with a passkey, Google, or your password"
        : "Sign in with Google or your password"
    : "Sign in with Google";
  return (
    <section className="auth-hero" aria-label="About Travel HQ">
      <span className="card-kicker">For households that travel together</span>
      <h1>Every booking for the household, in one trip plan.</h1>
      <p>
        Forward confirmation emails, see who is travelling when, and keep checklists in step — for
        everyone you plan with.
      </p>
      <ul className="auth-points">
        <li>
          <Check size={16} weight="bold" aria-hidden="true" />
          {signInPoint}
        </li>
        <li>
          <Check size={16} weight="bold" aria-hidden="true" />
          Join a household directly from an invite link
        </li>
        {passwordOn && (
          <li>
            <Check size={16} weight="bold" aria-hidden="true" />
            Manage passkeys, passwords, and active devices anytime under You
          </li>
        )}
      </ul>
    </section>
  );
}

function GoogleButton({
  label,
  next,
  invite,
  api,
  navigate,
}: {
  label: string;
  next: string;
  invite?: string;
  api: AuthApi;
  navigate: (url: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!invite) {
    return (
      <a className="btn btn-secondary auth-wide" href={signInHref(next)}>
        <GoogleLogo size={17} weight="bold" aria-hidden="true" />
        {label}
      </a>
    );
  }
  // An invite token travels only in a JSON body, never a URL: POST it, then
  // follow the server to Google.
  async function start() {
    setBusy(true);
    setError(null);
    try {
      const { url } = await api.auth.startInvite(invite!, next);
      navigate(url);
    } catch (err) {
      setError(
        err instanceof ApiError && err.status !== 0
          ? "Couldn't start sign-in for this invite. Open the invite link again in this browser, or ask for a new one."
          : errorMessage(err),
      );
      setBusy(false);
    }
  }
  return (
    <>
      <button
        type="button"
        className="btn btn-secondary auth-wide"
        disabled={busy}
        onClick={() => void start()}
      >
        <GoogleLogo size={17} weight="bold" aria-hidden="true" />
        {label}
      </button>
      {error && (
        <p className="warning" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

function PasswordInput({
  id,
  value,
  onChange,
  autoComplete,
  ariaDescribedBy,
  maxLength = 256,
}: {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  autoComplete: string;
  ariaDescribedBy?: string;
  maxLength?: number;
}) {
  const [shown, setShown] = useState(false);
  return (
    <div className="auth-password-wrap">
      <input
        id={id}
        type={shown ? "text" : "password"}
        autoComplete={autoComplete}
        required
        maxLength={maxLength}
        aria-describedby={ariaDescribedBy}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      <button
        type="button"
        className="auth-password-toggle"
        aria-label={shown ? "Hide password" : "Show password"}
        aria-pressed={shown}
        onClick={() => setShown((s) => !s)}
      >
        {shown ? <EyeSlash size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}
      </button>
    </div>
  );
}

function Divider({ children }: { children: ReactNode }) {
  return (
    <div className="auth-divider" role="presentation">
      <span>{children}</span>
    </div>
  );
}

function Alert({ message, tone = "danger" }: { message: string | null; tone?: "danger" | "warn" }) {
  if (!message) return null;
  if (tone === "warn") {
    return (
      <div className="auth-alert auth-alert--warn" role="alert">
        <Info size={16} aria-hidden="true" />
        <span>{message}</span>
      </div>
    );
  }
  return (
    <p className="auth-alert" role="alert">
      {message}
    </p>
  );
}

export function AuthErrorBanner({ code }: { code: AuthErrorCode | null }) {
  if (!code) return null;
  const copy = AUTH_ERROR_COPY[code];
  return (
    <div className="auth-alert auth-error-banner" role="alert" data-auth-error={code}>
      <p className="auth-error-text">
        <strong>{copy.title}</strong> — {copy.body}
      </p>
      {(copy.showDemoLink || copy.showContactEmail) && (
        <p className="auth-error-links">
          {copy.showDemoLink && (
            <a
              className="auth-link"
              href={INTERACTIVE_DEMO_URL}
              target="_blank"
              rel="noopener noreferrer"
            >
              Try the interactive demo
            </a>
          )}
          {copy.showDemoLink && copy.showContactEmail && " · "}
          {copy.showContactEmail && (
            <>
              Questions?{" "}
              <a className="auth-link" href={`mailto:${CONTACT_EMAIL}`}>
                {CONTACT_EMAIL}
              </a>
            </>
          )}
        </p>
      )}
    </div>
  );
}

function InviteFooter({ onDismiss }: { onDismiss: () => void }) {
  return (
    <div className="auth-invite-footer">
      <p className="auth-invite-status">Your household invite stays active in this tab.</p>
      <button type="button" className="auth-link auth-link-muted" onClick={onDismiss}>
        Back to standard sign-in
      </button>
    </div>
  );
}

function Notice({ message }: { message: string | null }) {
  return message ? (
    <p className="auth-notice" role="status">
      {message}
    </p>
  ) : null;
}

/** The server's own wording for a refused step, else a generic one. */
function failure(err: unknown): string {
  if (err instanceof ApiError && err.detail) return err.detail;
  return errorMessage(err);
}

/** Runs a form submit with busy/error state. */
function useSubmit() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (err) {
      setError(failure(err));
      setBusy(false);
    }
  }
  return { busy, error, run, setError };
}

// ------------------------------------------------------------------- cards

type Go = (view: AuthView, message?: string | null) => void;

function SignInCard({
  google,
  passkeyButton,
  passkeyError,
  authError,
  passwordOn,
  emailCodeOn,
  passkeyOn,
  selfServeSignupEnabled,
  headingIsH1,
  email,
  setEmail,
  invite,
  onDismissInvite,
  next,
  notice,
  api,
  navigate,
  go,
}: {
  google: ReactNode;
  passkeyButton: ReactNode;
  passkeyError: string | null;
  authError: AuthErrorCode | null;
  passwordOn: boolean;
  emailCodeOn: boolean;
  passkeyOn: boolean;
  selfServeSignupEnabled: boolean;
  headingIsH1: boolean;
  email: string;
  setEmail: (v: string) => void;
  invite?: string;
  onDismissInvite: () => void;
  next: string;
  notice: string | null;
  api: AuthApi;
  navigate: (url: string) => void;
  go: Go;
}) {
  const [mode, setMode] = useState<"password" | "code">("password");
  const [password, setPassword] = useState("");
  const { busy, error, run, setError } = useSubmit();

  function submitPassword(e: FormEvent) {
    e.preventDefault();
    void run(async () => {
      const result = await api.auth.login({ email, password, next, ...(invite ? { invite } : {}) });
      navigate(result.next);
    });
  }

  function submitEmailCode(e: FormEvent) {
    e.preventDefault();
    void run(async () => {
      const result = await api.auth.startEmailCode({
        email,
        next,
        ...(invite ? { invite } : {}),
      });
      setEmail(result.email);
      go("email-code");
    });
  }

  const hasQuickMethods = Boolean(google || passkeyButton);

  return (
    <section className="card auth-card" aria-labelledby="auth-signin-h">
      <CardHeading id="auth-signin-h" asH1={headingIsH1}>
        Sign in
      </CardHeading>
      <AuthErrorBanner code={authError} />
      <Notice message={notice} />
      {hasQuickMethods && (
        <div className="auth-quick-methods">
          {google}
          {passkeyButton}
        </div>
      )}
      <Alert message={passkeyError} tone="warn" />
      {passwordOn && (
        <>
          {hasQuickMethods && <Divider>or use your email</Divider>}
          {emailCodeOn && (
            <fieldset className="seg auth-mode-seg" aria-label="Email sign-in method">
              <button
                type="button"
                className={`seg-opt${mode === "password" ? " is-active" : ""}`}
                aria-pressed={mode === "password"}
                onClick={() => {
                  setError(null);
                  setMode("password");
                }}
              >
                <LockSimple size={14} aria-hidden="true" />
                Password
              </button>
              <button
                type="button"
                className={`seg-opt${mode === "code" ? " is-active" : ""}`}
                aria-pressed={mode === "code"}
                onClick={() => {
                  setError(null);
                  setMode("code");
                }}
              >
                <Sparkle size={14} aria-hidden="true" />
                Email link &amp; code
              </button>
            </fieldset>
          )}

          {mode === "password" ? (
            <form className="auth-form" onSubmit={submitPassword}>
              <label className="field">
                <span>Email</span>
                <input
                  type="email"
                  autoComplete={passkeyOn ? "username webauthn" : "username"}
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="you@example.com"
                />
              </label>
              {/* A div, not a <label>: the reset button must not sit inside the input's label. */}
              <div className="field">
                <div className="auth-label-row">
                  <label htmlFor="auth-signin-password">Password</label>
                  <button
                    type="button"
                    className="auth-link auth-link-sm"
                    onClick={() => go("forgot")}
                  >
                    Forgot password?
                  </button>
                </div>
                <PasswordInput
                  id="auth-signin-password"
                  autoComplete="current-password"
                  value={password}
                  onChange={setPassword}
                />
              </div>
              <Alert message={error} />
              <button type="submit" className="btn btn-primary auth-wide auth-cta" disabled={busy}>
                {busy ? "Signing in…" : "Sign in"}
              </button>
            </form>
          ) : (
            <form className="auth-form" onSubmit={submitEmailCode}>
              <label className="field">
                <span>Email</span>
                <input
                  type="email"
                  autoComplete={passkeyOn ? "username webauthn" : "username"}
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="you@example.com"
                />
              </label>
              <p className="text-muted auth-mode-note">
                We'll email you a one-click sign-in link and a 6-digit code — no password required.
              </p>
              <Alert message={error} />
              <button type="submit" className="btn btn-primary auth-wide auth-cta" disabled={busy}>
                {busy ? "Sending link & code…" : "Email me a sign-in link"}
              </button>
            </form>
          )}

          {selfServeSignupEnabled && (
            <p className="auth-foot">
              New to Travel HQ?{" "}
              <button type="button" className="auth-link" onClick={() => go("signup")}>
                Create an account
              </button>
            </p>
          )}
        </>
      )}
      {!selfServeSignupEnabled && (
        <div className="auth-invite-note" role="note" data-testid="invite-only-notice">
          <p style={{ margin: 0 }}>
            <strong>Invite-only early access.</strong> New households join via an invite link from a
            household owner.
          </p>
          <p style={{ margin: "6px 0 0" }}>
            Just exploring?{" "}
            <a
              className="auth-link"
              href={INTERACTIVE_DEMO_URL}
              target="_blank"
              rel="noopener noreferrer"
            >
              Try the interactive demo
            </a>
            .
          </p>
        </div>
      )}
      {invite && <InviteFooter onDismiss={onDismissInvite} />}
    </section>
  );
}

function PasswordRules({ password }: { password: string }) {
  const longEnough = [...password].length >= MIN_PASSWORD_CHARS;
  return (
    <ul className="auth-rules" id="auth-password-rules">
      <li className={longEnough ? "is-met" : undefined}>
        <Check size={14} weight="bold" aria-hidden="true" />
        At least {MIN_PASSWORD_CHARS} characters
        {longEnough ? "" : ` (${[...password].length} so far)`}
      </li>
      <li>
        <Check size={14} weight="bold" aria-hidden="true" />
        Not in a known password breach (checked when you continue)
      </li>
    </ul>
  );
}

function SignUpCard({
  google,
  authError,
  emailCodeOn,
  headingIsH1,
  email,
  setEmail,
  invite,
  onDismissInvite,
  next,
  api,
  go,
}: {
  google: ReactNode;
  authError: AuthErrorCode | null;
  emailCodeOn: boolean;
  headingIsH1: boolean;
  email: string;
  setEmail: (v: string) => void;
  invite?: string;
  onDismissInvite: () => void;
  next: string;
  api: AuthApi;
  go: Go;
}) {
  const [mode, setMode] = useState<"password" | "code">("password");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const { busy, error, run, setError } = useSubmit();

  function submit(e: FormEvent) {
    e.preventDefault();
    if (mode === "code") {
      void run(async () => {
        const result = await api.auth.startEmailCode({
          email,
          next,
          ...(name.trim() ? { name: name.trim() } : {}),
          ...(invite ? { invite } : {}),
        });
        setEmail(result.email);
        go("email-code");
      });
      return;
    }
    if ([...password].length < MIN_PASSWORD_CHARS) {
      setError(`Use at least ${MIN_PASSWORD_CHARS} characters.`);
      return;
    }
    void run(async () => {
      const result = await api.auth.signup({
        email,
        password,
        ...(name.trim() ? { name: name.trim() } : {}),
        ...(invite ? { invite } : {}),
      });
      setEmail(result.email);
      go("verify");
    });
  }

  return (
    <section className="card auth-card" aria-labelledby="auth-signup-h">
      <div>
        <CardHeading id="auth-signup-h" asH1={headingIsH1}>
          Create your account
        </CardHeading>
        <p className="text-muted auth-sub">
          {google
            ? emailCodeOn
              ? "Use Google, a one-time email link, or your email and a password."
              : "Use Google or your email and a password."
            : "Create an account with your email."}
        </p>
      </div>
      <AuthErrorBanner code={authError} />
      {google}
      {google && <Divider>or</Divider>}
      {emailCodeOn && (
        <fieldset className="seg auth-mode-seg" aria-label="Sign-up method">
          <button
            type="button"
            className={`seg-opt${mode === "password" ? " is-active" : ""}`}
            aria-pressed={mode === "password"}
            onClick={() => {
              setError(null);
              setMode("password");
            }}
          >
            <LockSimple size={14} aria-hidden="true" />
            With password
          </button>
          <button
            type="button"
            className={`seg-opt${mode === "code" ? " is-active" : ""}`}
            aria-pressed={mode === "code"}
            onClick={() => {
              setError(null);
              setMode("code");
            }}
          >
            <Sparkle size={14} aria-hidden="true" />
            Passwordless
          </button>
        </fieldset>
      )}
      <form className="auth-form" onSubmit={submit}>
        <label className="field">
          <span>Your name</span>
          <input
            type="text"
            autoComplete="name"
            maxLength={100}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label className="field">
          <span>Email</span>
          <input
            type="email"
            autoComplete="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="you@example.com"
          />
        </label>
        {mode === "password" ? (
          <>
            <div className="field">
              <div className="auth-label-row">
                <label htmlFor="auth-signup-password">Password</label>
              </div>
              <PasswordInput
                id="auth-signup-password"
                autoComplete="new-password"
                ariaDescribedBy="auth-password-rules"
                value={password}
                onChange={setPassword}
              />
            </div>
            <PasswordRules password={password} />
          </>
        ) : (
          <p className="text-muted auth-mode-note">
            No password to remember — we'll send a one-time link &amp; code, and you can add a
            passkey (Face ID / Touch ID) once you're in.
          </p>
        )}
        {invite && (
          <p className="auth-invite-note">Your invite is applied when you confirm your email.</p>
        )}
        <Alert message={error} />
        <button type="submit" className="btn btn-primary auth-wide auth-cta" disabled={busy}>
          {mode === "code"
            ? busy
              ? "Sending link & code…"
              : "Email me a sign-in link"
            : busy
              ? "Creating account…"
              : "Create account"}
        </button>
      </form>
      <p className="auth-foot">
        Already have an account?{" "}
        <button type="button" className="auth-link" onClick={() => go("signin")}>
          Sign in
        </button>
      </p>
      {invite && <InviteFooter onDismiss={onDismissInvite} />}
    </section>
  );
}

function CodeField({
  value,
  onChange,
  label,
}: {
  value: string;
  onChange: (v: string) => void;
  label: string;
}) {
  return (
    <label className="field">
      <span>{label}</span>
      <input
        className="auth-code"
        inputMode="numeric"
        autoComplete="one-time-code"
        pattern="[0-9 -]*"
        maxLength={20}
        required
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onPaste={(e) => {
          const text = e.clipboardData?.getData("text");
          if (typeof text === "string") {
            e.preventDefault();
            onChange(text.trim().slice(0, 20));
          }
        }}
        placeholder="000 000"
      />
    </label>
  );
}

function CheckInbox({ email, children }: { email: string; children: ReactNode }) {
  return (
    <>
      <EnvelopeSimple size={36} color="var(--color-accent)" aria-hidden="true" />
      <p className="text-muted auth-sub">
        {children} <strong>{email}</strong>. It expires in 15 minutes.
      </p>
    </>
  );
}

function CodeVerifyCard({
  headingId,
  headingIsH1,
  email,
  notice,
  inboxMessage,
  codeLabel,
  submitLabel,
  submittingLabel,
  resendLabel,
  resentMessage,
  backLabel,
  backView,
  altAction,
  footnote,
  onVerify,
  onResend,
  navigate,
  go,
}: {
  headingId: string;
  headingIsH1: boolean;
  email: string;
  notice: string | null;
  inboxMessage: string;
  codeLabel: string;
  submitLabel: string;
  submittingLabel: string;
  resendLabel: string;
  resentMessage: string;
  backLabel: string;
  backView: AuthView;
  altAction?: { prompt?: string; label: string; view: AuthView };
  footnote: string;
  onVerify: (code: string) => Promise<{ next: string }>;
  onResend: () => Promise<unknown>;
  navigate: (url: string) => void;
  go: Go;
}) {
  const [code, setCode] = useState("");
  const [resent, setResent] = useState<string | null>(notice);
  const [resending, setResending] = useState(false);
  const { busy, error, run, setError } = useSubmit();

  function submit(e: FormEvent) {
    e.preventDefault();
    void run(async () => {
      const result = await onVerify(code);
      navigate(result.next);
    });
  }

  async function resend() {
    if (resending) return;
    setResending(true);
    setError(null);
    try {
      await onResend();
      setResent(resentMessage);
    } catch (err) {
      setError(failure(err));
    } finally {
      setResending(false);
    }
  }

  return (
    <section className="card auth-card" aria-labelledby={headingId}>
      <CardHeading id={headingId} asH1={headingIsH1}>
        Check your inbox
      </CardHeading>
      <CheckInbox email={email}>{inboxMessage}</CheckInbox>
      <Notice message={resent} />
      <form className="auth-form" onSubmit={submit}>
        <CodeField label={codeLabel} value={code} onChange={setCode} />
        <Alert message={error} />
        <button type="submit" className="btn btn-primary auth-wide auth-cta" disabled={busy}>
          {busy ? submittingLabel : submitLabel}
        </button>
      </form>
      <div className="auth-row">
        <span className="text-muted">
          No email?{" "}
          <button
            type="button"
            className="auth-link"
            disabled={resending}
            onClick={() => void resend()}
          >
            {resending ? "Sending…" : resendLabel}
          </button>
        </span>
        <button type="button" className="auth-link" onClick={() => go(backView)}>
          {backLabel}
        </button>
      </div>
      {altAction && (
        <p className="auth-foot">
          {altAction.prompt ? `${altAction.prompt} ` : null}
          <button type="button" className="auth-link" onClick={() => go(altAction.view)}>
            {altAction.label}
          </button>
        </p>
      )}
      <p className="auth-small">{footnote}</p>
    </section>
  );
}

function ForgotCard({
  headingIsH1,
  email,
  setEmail,
  invite,
  api,
  go,
}: {
  headingIsH1: boolean;
  email: string;
  setEmail: (v: string) => void;
  invite?: string;
  api: AuthApi;
  go: Go;
}) {
  const { busy, error, run } = useSubmit();
  function submit(e: FormEvent) {
    e.preventDefault();
    void run(async () => {
      const result = await api.auth.forgotPassword(email);
      setEmail(result.email);
      go("reset");
    });
  }
  return (
    <section className="card auth-card" aria-labelledby="auth-forgot-h">
      <div>
        <CardHeading id="auth-forgot-h" asH1={headingIsH1}>
          Reset your password
        </CardHeading>
        <p className="text-muted auth-sub">We'll email you a code to choose a new password.</p>
      </div>
      <form className="auth-form" onSubmit={submit}>
        <label className="field">
          <span>Email</span>
          <input
            type="email"
            autoComplete="username"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </label>
        {invite && (
          <p className="auth-invite-note">
            Your invite will be applied after you save your new password.
          </p>
        )}
        <Alert message={error} />
        <button type="submit" className="btn btn-primary auth-wide auth-cta" disabled={busy}>
          {busy ? "Sending…" : "Email me a code"}
        </button>
      </form>
      <p className="auth-foot">
        <button type="button" className="auth-link" onClick={() => go("signin")}>
          Back to sign in
        </button>
      </p>
    </section>
  );
}

function ResetCard({
  headingIsH1,
  email,
  invite,
  next,
  notice,
  api,
  navigate,
  go,
}: {
  headingIsH1: boolean;
  email: string;
  invite?: string;
  next: string;
  notice: string | null;
  api: AuthApi;
  navigate: (url: string) => void;
  go: Go;
}) {
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const { busy, error, run, setError } = useSubmit();
  function submit(e: FormEvent) {
    e.preventDefault();
    if ([...password].length < MIN_PASSWORD_CHARS) {
      setError(`Use at least ${MIN_PASSWORD_CHARS} characters.`);
      return;
    }
    void run(async () => {
      const result = await api.auth.resetPassword({
        email,
        code,
        password,
        next,
        ...(invite ? { invite } : {}),
      });
      navigate(result.next);
    });
  }
  return (
    <section className="card auth-card" aria-labelledby="auth-reset-h">
      <CardHeading id="auth-reset-h" asH1={headingIsH1}>
        Choose a new password
      </CardHeading>
      <CheckInbox email={email}>
        If there's an account for this address, we sent a 6-digit code to
      </CheckInbox>
      <Notice message={notice} />
      <form className="auth-form" onSubmit={submit}>
        <CodeField label="Reset code" value={code} onChange={setCode} />
        <div className="field">
          <div className="auth-label-row">
            <label htmlFor="auth-reset-password">New password</label>
          </div>
          <PasswordInput
            id="auth-reset-password"
            autoComplete="new-password"
            ariaDescribedBy="auth-password-rules"
            value={password}
            onChange={setPassword}
          />
        </div>
        <PasswordRules password={password} />
        {invite && (
          <p className="auth-invite-note">
            Your invite will be applied after you save your new password.
          </p>
        )}
        <Alert message={error} />
        <button type="submit" className="btn btn-primary auth-wide auth-cta" disabled={busy}>
          {busy ? "Saving…" : "Save password and sign in"}
        </button>
      </form>
      <p className="auth-small">Saving a new password signs you out on every other device.</p>
      <p className="auth-foot">
        <button type="button" className="auth-link" onClick={() => go("forgot")}>
          Send a new code
        </button>
      </p>
    </section>
  );
}
