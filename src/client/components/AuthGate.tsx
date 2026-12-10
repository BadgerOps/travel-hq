import { useState, type ReactNode } from "react";
import { api as defaultApi } from "../api/client.js";
import { useHouseholds } from "../api/identity.js";
import { errorMessage } from "../lib/errors.js";
import { usePageTitle } from "../lib/usePageTitle.js";

/**
 * The two states that are not an ordinary page (#85, #90):
 *
 *  - signed out (no or an expired session): a sign-in link that comes back to
 *    the page you were on;
 *  - signed in, but in no household: create one (when the deployment allows
 *    it -- the server decides, and its 403 is shown verbatim) or wait for an
 *    invite.
 *
 * Everything else renders `children` untouched.
 */
export function AuthGate({
  children,
  api = defaultApi,
}: {
  children: ReactNode;
  api?: Pick<typeof defaultApi, "households">;
}) {
  const { status, signIn } = useHouseholds();
  if (status === "signedOut") return <SignedOut signIn={signIn} />;
  if (status === "noHousehold") return <NoHousehold api={api} />;
  return <>{children}</>;
}

export function signInHref(path = currentPath()): string {
  return `/auth/google/start?next=${encodeURIComponent(path)}`;
}

function currentPath(): string {
  if (typeof window === "undefined") return "/";
  return `${window.location.pathname}${window.location.search}${window.location.hash}`;
}

/**
 * Only offers Google when the server said this deployment uses it. Behind
 * Cloudflare Access (or when the server did not say), /auth/google/start is a
 * 404; the way back in is a reload, which sends Access through its own login.
 */
function SignedOut({ signIn }: { signIn: "google" | "access" | null }) {
  usePageTitle("Sign in");
  return (
    <main className="auth-gate">
      <h1 className="heading-banner">Travel HQ</h1>
      <p className="text-muted">You are signed out.</p>
      {signIn === "google" ? (
        <a className="btn btn-primary" href={signInHref()}>
          Sign in with Google
        </a>
      ) : (
        <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>
          Reload to sign in
        </button>
      )}
    </main>
  );
}

function NoHousehold({ api }: { api: Pick<typeof defaultApi, "households"> }) {
  usePageTitle("Create household");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function create() {
    setBusy(true);
    setError(null);
    try {
      await api.households.create(name.trim());
      // A fresh load picks the new household up through the normal path.
      window.location.assign("/");
    } catch (err) {
      setError(
        err instanceof Error && "status" in err && (err as { status: number }).status === 403
          ? "Creating a household needs an invite on this Travel HQ. Ask a household owner, or the operator, for an invite link."
          : errorMessage(err),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth-gate">
      <h1 className="heading-banner">You're not in a household yet</h1>
      <p className="text-muted">
        Open an invite link from a household owner to join theirs, or create a household of your
        own.
      </p>
      <label className="field">
        <span>Household name</span>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="The Smiths" />
      </label>
      <p>
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy || name.trim() === ""}
          onClick={() => void create()}
        >
          Create household
        </button>
      </p>
      {error && (
        <p className="warning" role="alert">
          {error}
        </p>
      )}
    </main>
  );
}
