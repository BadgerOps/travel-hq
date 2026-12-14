import { useEffect, useRef, useState } from "react";
import { PaperPlaneTilt } from "@phosphor-icons/react";
import { ApiError, api as defaultApi } from "../../api/client.js";
import { broadcastSignedIn } from "../../lib/auth-sync.js";
import { errorMessage } from "../../lib/errors.js";
import { usePageTitle } from "../../lib/usePageTitle.js";
import { safeNextPath } from "../../../shared/safe-next-path.js";
import "./auth.css";

export const MAGIC_SIGNIN_PATH = "/magic-signin";

/**
 * Reads the one-time magic sign-in token from `#<token>` and immediately strips
 * it from the address bar and history before React renders. Because URL
 * fragments never leave the browser, email link-preview scanners cannot consume
 * the token and the token never appears in server/proxy logs.
 */
export function takeMagicSignInToken(
  loc: Location = window.location,
  hist: History = window.history,
): { token: string | null; next: string } {
  if (loc.pathname !== MAGIC_SIGNIN_PATH) return { token: null, next: "/" };
  const raw = loc.hash.startsWith("#") ? loc.hash.slice(1) : "";
  const params = new URLSearchParams(loc.search);
  const next = safeNextPath(params.get("next"), loc.origin);
  hist.replaceState(hist.state, "", MAGIC_SIGNIN_PATH);
  if (raw === "") return { token: null, next };
  try {
    return { token: decodeURIComponent(raw), next };
  } catch {
    return { token: null, next };
  }
}

export function MagicSignInLanding({
  token,
  next = "/",
  api = defaultApi,
  navigate = (url: string) => window.location.assign(url),
}: {
  token: string | null;
  next?: string;
  api?: Pick<typeof defaultApi, "auth">;
  navigate?: (url: string) => void;
}) {
  const baseOrigin = typeof window !== "undefined" ? window.location.origin : undefined;
  const safeNext = safeNextPath(next, baseOrigin);
  const [error, setError] = useState<string | null>(
    token
      ? null
      : "This sign-in link is missing its code. Open the link directly from your email, or request a new one.",
  );
  const startedRef = useRef(false);

  usePageTitle(error ? "Sign-in link expired" : "Signing in");

  useEffect(() => {
    if (!token || startedRef.current) return;
    startedRef.current = true;
    let cancelled = false;
    api.auth
      .verifyMagicLink({ token, next: safeNext })
      .then((res) => {
        if (cancelled) return;
        const verifiedNext = safeNextPath(res.next, baseOrigin);
        broadcastSignedIn(verifiedNext);
        navigate(verifiedNext);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof ApiError && err.detail ? err.detail : errorMessage(err));
      });
    return () => {
      cancelled = true;
    };
  }, [api, baseOrigin, navigate, safeNext, token]);

  return (
    <div className="auth-page">
      <header className="top-nav auth-topbar">
        <span className="nav-brand auth-brand">
          <PaperPlaneTilt size={20} color="var(--color-accent)" aria-hidden="true" />
          <span>Travel HQ</span>
        </span>
      </header>
      <main className="auth-main">
        <div className="auth-column">
          <section className="card auth-card" aria-labelledby="magic-signin-h">
            {error ? (
              <>
                <h1 id="magic-signin-h" className="auth-card-title">
                  Sign-in link couldn't be used
                </h1>
                <p className="auth-alert" role="alert">
                  {error}
                </p>
                <a className="btn btn-primary auth-wide" href={safeNext}>
                  Back to sign in
                </a>
              </>
            ) : (
              <>
                <h1 id="magic-signin-h" className="auth-card-title">
                  Signing you in…
                </h1>
                <p className="text-muted auth-sub" role="status">
                  Confirming your one-time sign-in link. You'll be redirected in a moment.
                </p>
              </>
            )}
          </section>
        </div>
      </main>
    </div>
  );
}
