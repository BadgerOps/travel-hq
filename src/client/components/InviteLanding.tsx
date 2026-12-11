import { useEffect, useState } from "react";
import { api as defaultApi } from "../api/client.js";
import type { SignInMethods } from "../api/client.js";
import { usePageTitle } from "../lib/usePageTitle.js";
import { SignInScreen } from "./auth/SignInScreen.js";

export const INVITE_PATH = "/invite";

/**
 * Reads a copy-link invite token from `#<token>` and immediately erases it
 * from the address bar and history. Call ONCE, before React renders: a
 * fragment is never sent in any HTTP request, so the token reaches the server
 * only in the JSON body InviteLanding posts.
 */
export function takeInviteToken(
  loc: Location = window.location,
  hist: History = window.history,
): string | null {
  if (loc.pathname !== INVITE_PATH) return null;
  const raw = loc.hash.startsWith("#") ? loc.hash.slice(1) : "";
  hist.replaceState(hist.state, "", INVITE_PATH);
  if (raw === "") return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

/**
 * The /invite page (#85). Rendered outside the signed-in app: whoever opens an
 * invite is usually not signed in yet. It offers every sign-in method the
 * deployment has -- Google, or creating / signing in to an email + password
 * account -- each carrying the invite. Nothing is sent until the person
 * chooses to continue.
 */
export function InviteLanding({
  token,
  api = defaultApi,
  navigate = (url: string) => window.location.assign(url),
}: {
  token: string | null;
  api?: Pick<typeof defaultApi, "auth">;
  navigate?: (url: string) => void;
}) {
  const [methods, setMethods] = useState<SignInMethods | null>(null);

  useEffect(() => {
    if (!token) return;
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
  }, [api, token]);

  usePageTitle(token ? "Accept invite" : "Invite link incomplete");

  if (!token) {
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
      initialView={methods.password ? "signup" : "signin"}
      invite={token}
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
