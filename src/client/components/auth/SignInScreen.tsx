import { useState, type FormEvent, type ReactNode } from "react";
import { Check, EnvelopeSimple, GoogleLogo, Moon, PaperPlaneTilt, Sun } from "@phosphor-icons/react";
import { ApiError, api as defaultApi } from "../../api/client.js";
import type { SignInMethods } from "../../api/client.js";
import { applyTheme, useTheme } from "../../lib/theme.js";
import { errorMessage } from "../../lib/errors.js";
import "./auth.css";

/**
 * Travel HQ's own sign-in screens (Option A): Google, or email + password,
 * with sign-up, email verification and password reset. Rendered by AuthGate
 * when signed out, and by the /invite page with the invite's token.
 *
 * Every successful step answers `{ next }` and the browser does a full
 * navigation there, so the app boots fresh with the new session cookie.
 */
export type AuthView = "signin" | "signup" | "verify" | "forgot" | "reset";

export const SIGNUP_PATH = "/signup";
export const FORGOT_PASSWORD_PATH = "/forgot-password";
const AUTH_PATHS = new Set([SIGNUP_PATH, FORGOT_PASSWORD_PATH, "/signin"]);
export const MIN_PASSWORD_CHARS = 12;

/** Which screen a signed-out visitor lands on, from the address they opened. */
export function initialAuthView(pathname: string): AuthView {
  if (pathname === SIGNUP_PATH) return "signup";
  if (pathname === FORGOT_PASSWORD_PATH) return "forgot";
  return "signin";
}

/** Where to go after signing in: back to the page that needed it, never to an auth screen. */
export function returnPath(loc: Pick<Location, "pathname" | "search" | "hash"> = window.location): string {
  if (AUTH_PATHS.has(loc.pathname)) return "/";
  return `${loc.pathname}${loc.search}${loc.hash}`;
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
  intro,
  api = defaultApi,
  navigate = (url: string) => window.location.assign(url),
}: {
  methods: SignInMethods;
  next: string;
  initialView?: AuthView;
  /** An invite token from /invite#<token>: applied by whichever method is used. */
  invite?: string;
  /** Shown above the card, e.g. "You've been invited". */
  intro?: ReactNode;
  api?: AuthApi;
  navigate?: (url: string) => void;
}) {
  const passwordOn = methods.password;
  const [view, setView] = useState<AuthView>(passwordOn ? initialView : "signin");
  const [email, setEmail] = useState("");
  const [notice, setNotice] = useState<string | null>(null);

  function go(nextView: AuthView, message: string | null = null) {
    setNotice(message);
    setView(nextView);
  }

  const google = methods.google ? (
    <GoogleButton
      label={view === "signup" ? "Sign up with Google" : "Continue with Google"}
      next={next}
      invite={invite}
      api={api}
      navigate={navigate}
    />
  ) : null;

  let card: ReactNode;
  switch (view) {
    case "signin":
      card = (
        <SignInCard
          google={google}
          passwordOn={passwordOn}
          email={email}
          setEmail={setEmail}
          invite={invite}
          next={next}
          notice={notice}
          api={api}
          navigate={navigate}
          go={go}
        />
      );
      break;
    case "signup":
      card = (
        <SignUpCard google={google} email={email} setEmail={setEmail} invite={invite} api={api} go={go} />
      );
      break;
    case "verify":
      card = <VerifyCard email={email} next={next} notice={notice} api={api} navigate={navigate} go={go} />;
      break;
    case "forgot":
      card = <ForgotCard email={email} setEmail={setEmail} api={api} go={go} />;
      break;
    case "reset":
      card = <ResetCard email={email} next={next} notice={notice} api={api} navigate={navigate} go={go} />;
      break;
  }

  return (
    <div className="auth-page">
      <AuthHeader passwordOn={passwordOn} view={view} go={go} />
      <main className={view === "signin" && !intro ? "auth-main auth-main--hero" : "auth-main"}>
        {view === "signin" && !intro && <AuthHero passwordOn={passwordOn} />}
        <div className="auth-column">
          {intro}
          {card}
        </div>
      </main>
    </div>
  );
}

// ------------------------------------------------------------------ chrome

function AuthHeader({ passwordOn, view, go }: { passwordOn: boolean; view: AuthView; go: (v: AuthView) => void }) {
  const themeId = useTheme();
  const nextTheme = themeId === "dark" ? "light" : "dark";
  return (
    <nav className="top-nav auth-topbar" aria-label="Account">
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
        <>
          <button type="button" className="btn btn-ghost" aria-pressed={view === "signin"} onClick={() => go("signin")}>
            Sign in
          </button>
          <button type="button" className="btn btn-primary" aria-pressed={view === "signup"} onClick={() => go("signup")}>
            Sign up
          </button>
        </>
      )}
    </nav>
  );
}

function AuthHero({ passwordOn }: { passwordOn: boolean }) {
  return (
    <section className="auth-hero" aria-label="About Travel HQ">
      <span className="card-kicker">For households that travel together</span>
      <h1>Every booking for the household, in one trip plan.</h1>
      <p>
        Forward confirmation emails, see who is travelling when, and keep checklists in step — for everyone you plan
        with.
      </p>
      <ul className="auth-points">
        <li>
          <Check size={16} weight="bold" aria-hidden="true" />
          {passwordOn ? "Sign in with Google, or with your email and a password" : "Sign in with Google"}
        </li>
        <li>
          <Check size={16} weight="bold" aria-hidden="true" />
          Join a household from an invite link
        </li>
        {passwordOn && (
          <li>
            <Check size={16} weight="bold" aria-hidden="true" />
            Add or remove sign-in methods any time in Settings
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
      <button type="button" className="btn btn-secondary auth-wide" disabled={busy} onClick={() => void start()}>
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

function Divider({ children }: { children: ReactNode }) {
  return (
    <div className="auth-divider" role="presentation">
      <span>{children}</span>
    </div>
  );
}

function Alert({ message }: { message: string | null }) {
  return message ? (
    <p className="auth-alert" role="alert">
      {message}
    </p>
  ) : null;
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
  passwordOn,
  email,
  setEmail,
  invite,
  next,
  notice,
  api,
  navigate,
  go,
}: {
  google: ReactNode;
  passwordOn: boolean;
  email: string;
  setEmail: (v: string) => void;
  invite?: string;
  next: string;
  notice: string | null;
  api: AuthApi;
  navigate: (url: string) => void;
  go: Go;
}) {
  const [password, setPassword] = useState("");
  const { busy, error, run } = useSubmit();

  function submit(e: FormEvent) {
    e.preventDefault();
    void run(async () => {
      const result = await api.auth.login({ email, password, next, ...(invite ? { invite } : {}) });
      navigate(result.next);
    });
  }

  return (
    <section className="card auth-card" aria-labelledby="auth-signin-h">
      <h2 id="auth-signin-h">Sign in</h2>
      <Notice message={notice} />
      {google}
      {passwordOn && (
        <>
          {google && <Divider>or use your email</Divider>}
          <form className="auth-form" onSubmit={submit}>
            <label className="field">
              <span>Email</span>
              <input
                type="email"
                autoComplete="username"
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
                <button type="button" className="auth-link auth-link-sm" onClick={() => go("forgot")}>
                  Forgot password?
                </button>
              </div>
              <input
                id="auth-signin-password"
                type="password"
                autoComplete="current-password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
            <Alert message={error} />
            <button type="submit" className="btn btn-primary auth-wide auth-cta" disabled={busy}>
              {busy ? "Signing in…" : "Sign in"}
            </button>
          </form>
          <p className="auth-foot">
            New to Travel HQ?{" "}
            <button type="button" className="auth-link" onClick={() => go("signup")}>
              Create an account
            </button>
          </p>
        </>
      )}
    </section>
  );
}

function PasswordRules({ password }: { password: string }) {
  const longEnough = [...password].length >= MIN_PASSWORD_CHARS;
  return (
    <ul className="auth-rules" id="auth-password-rules">
      <li className={longEnough ? "is-met" : undefined}>
        <Check size={14} weight="bold" aria-hidden="true" />
        At least {MIN_PASSWORD_CHARS} characters{longEnough ? "" : ` (${[...password].length} so far)`}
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
  email,
  setEmail,
  invite,
  api,
  go,
}: {
  google: ReactNode;
  email: string;
  setEmail: (v: string) => void;
  invite?: string;
  api: AuthApi;
  go: Go;
}) {
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const { busy, error, run, setError } = useSubmit();

  function submit(e: FormEvent) {
    e.preventDefault();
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
        <h2 id="auth-signup-h">Create your account</h2>
        <p className="text-muted auth-sub">{google ? "Use Google, or your email and a password." : "Use your email and a password."}</p>
      </div>
      {google}
      {google && <Divider>or</Divider>}
      <form className="auth-form" onSubmit={submit}>
        <label className="field">
          <span>Your name</span>
          <input type="text" autoComplete="name" maxLength={100} value={name} onChange={(e) => setName(e.target.value)} />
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
        <label className="field">
          <span>Password</span>
          <input
            type="password"
            autoComplete="new-password"
            required
            maxLength={256}
            aria-describedby="auth-password-rules"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        <PasswordRules password={password} />
        {invite && <p className="auth-invite-note">Your invite is applied when you confirm your email.</p>}
        <Alert message={error} />
        <button type="submit" className="btn btn-primary auth-wide auth-cta" disabled={busy}>
          {busy ? "Creating account…" : "Create account"}
        </button>
      </form>
      <p className="auth-foot">
        Already have an account?{" "}
        <button type="button" className="auth-link" onClick={() => go("signin")}>
          Sign in
        </button>
      </p>
    </section>
  );
}

function CodeField({ value, onChange, label }: { value: string; onChange: (v: string) => void; label: string }) {
  return (
    <label className="field">
      <span>{label}</span>
      <input
        className="auth-code"
        inputMode="numeric"
        autoComplete="one-time-code"
        pattern="[0-9 -]*"
        maxLength={7}
        required
        value={value}
        onChange={(e) => onChange(e.target.value)}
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

function VerifyCard({
  email,
  next,
  notice,
  api,
  navigate,
  go,
}: {
  email: string;
  next: string;
  notice: string | null;
  api: AuthApi;
  navigate: (url: string) => void;
  go: Go;
}) {
  const [code, setCode] = useState("");
  const [resent, setResent] = useState<string | null>(notice);
  const { busy, error, run, setError } = useSubmit();

  function submit(e: FormEvent) {
    e.preventDefault();
    void run(async () => {
      const result = await api.auth.verifySignup({ email, code, next });
      navigate(result.next);
    });
  }

  async function resend() {
    setError(null);
    try {
      await api.auth.resendSignup(email);
      setResent("We sent a new code. Use the newest email.");
    } catch (err) {
      setError(failure(err));
    }
  }

  return (
    <section className="card auth-card" aria-labelledby="auth-verify-h">
      <h2 id="auth-verify-h">Check your inbox</h2>
      <CheckInbox email={email}>If this address can sign up, we sent a 6-digit code to</CheckInbox>
      <Notice message={resent} />
      <form className="auth-form" onSubmit={submit}>
        <CodeField label="Verification code" value={code} onChange={setCode} />
        <Alert message={error} />
        <button type="submit" className="btn btn-primary auth-wide auth-cta" disabled={busy}>
          {busy ? "Verifying…" : "Verify and continue"}
        </button>
      </form>
      <div className="auth-row">
        <span className="text-muted">
          No email?{" "}
          <button type="button" className="auth-link" onClick={() => void resend()}>
            Resend code
          </button>
        </span>
        <button type="button" className="auth-link" onClick={() => go("signup")}>
          Change email
        </button>
      </div>
      <p className="auth-small">
        Next: you join the household from your invite, or create one if this Travel HQ allows it.
      </p>
    </section>
  );
}

function ForgotCard({
  email,
  setEmail,
  api,
  go,
}: {
  email: string;
  setEmail: (v: string) => void;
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
        <h2 id="auth-forgot-h">Reset your password</h2>
        <p className="text-muted auth-sub">We'll email you a code to choose a new password.</p>
      </div>
      <form className="auth-form" onSubmit={submit}>
        <label className="field">
          <span>Email</span>
          <input type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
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
  email,
  next,
  notice,
  api,
  navigate,
  go,
}: {
  email: string;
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
      const result = await api.auth.resetPassword({ email, code, password, next });
      navigate(result.next);
    });
  }
  return (
    <section className="card auth-card" aria-labelledby="auth-reset-h">
      <h2 id="auth-reset-h">Choose a new password</h2>
      <CheckInbox email={email}>If there's an account for this address, we sent a 6-digit code to</CheckInbox>
      <Notice message={notice} />
      <form className="auth-form" onSubmit={submit}>
        <CodeField label="Reset code" value={code} onChange={setCode} />
        <label className="field">
          <span>New password</span>
          <input
            type="password"
            autoComplete="new-password"
            required
            maxLength={256}
            aria-describedby="auth-password-rules"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        <PasswordRules password={password} />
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
