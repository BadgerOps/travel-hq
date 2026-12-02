import { useState, type ReactNode } from "react";
import { api as defaultApi } from "../api/client.js";
import { useHouseholds } from "../api/identity.js";
import { errorMessage } from "../lib/errors.js";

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
  const { status } = useHouseholds();
  if (status === "signedOut") return <SignedOut />;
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

function SignedOut() {
  return (
    <main className="auth-gate">
      <h2>Travel HQ</h2>
      <p className="text-muted">You are signed out.</p>
      <a className="btn btn-primary" href={signInHref()}>
        Sign in with Google
      </a>
    </main>
  );
}

function NoHousehold({ api }: { api: Pick<typeof defaultApi, "households"> }) {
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
      <h2>You're not in a household yet</h2>
      <p className="text-muted">
        Open an invite link from a household owner to join theirs, or create a household of your own.
      </p>
      <label className="field">
        <span>Household name</span>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="The Smiths" />
      </label>
      <p>
        <button type="button" className="btn btn-primary" disabled={busy || name.trim() === ""} onClick={() => void create()}>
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
