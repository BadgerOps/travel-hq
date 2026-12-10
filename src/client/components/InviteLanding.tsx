import { useState } from "react";
import { ApiError, api as defaultApi } from "../api/client.js";
import { errorMessage } from "../lib/errors.js";
import { usePageTitle } from "../lib/usePageTitle.js";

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
 * invite is usually not signed in yet. One click posts the token and follows
 * the server to Google; nothing is sent until the person chooses to continue.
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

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

  async function accept() {
    setBusy(true);
    setError(null);
    try {
      const { url } = await api.auth.startInvite(token!);
      navigate(url);
    } catch (err) {
      // The app's generic wording ("You do not have permission to see this")
      // means nothing on a page with nothing to see; say what to do instead.
      setError(
        err instanceof ApiError && err.status !== 0
          ? "Couldn't start sign-in for this invite. Open the invite link again in this browser, or ask for a new one."
          : errorMessage(err),
      );
      setBusy(false);
    }
  }

  return (
    <main className="auth-gate">
      <h1 className="heading-banner">You've been invited to Travel HQ</h1>
      <p className="text-muted">Sign in with the Google account this invite was sent to.</p>
      <button
        type="button"
        className="btn btn-primary"
        disabled={busy}
        onClick={() => void accept()}
      >
        Continue with Google
      </button>
      {error && (
        <p className="warning" role="alert">
          {error}
        </p>
      )}
    </main>
  );
}
