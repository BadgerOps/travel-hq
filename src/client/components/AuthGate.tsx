import { Suspense, lazy, useState, type ReactNode } from "react";
import { api as defaultApi } from "../api/client.js";
import { useHouseholds } from "../api/identity.js";
import { initialAuthView, returnPath } from "../lib/auth-routes.js";
import { errorMessage } from "../lib/errors.js";
import { usePageTitle } from "../lib/usePageTitle.js";
import type { SignInMethods } from "../api/client.js";
import { ChunkErrorBoundary } from "./ChunkErrorBoundary.js";

const SignInScreen = lazy(() =>
  import("./auth/SignInScreen.js").then((m) => ({ default: m.SignInScreen })),
);

/**
 * The two states that are not an ordinary page (#85, #90):
 *
 *  - signed out (no or an expired session): the sign-in screens (Google and/or
 *    email + password), coming back to the page you were on;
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
  const { status, signInMethods } = useHouseholds();
  if (status === "signedOut") return <SignedOut methods={signInMethods} />;
  if (status === "noHousehold") return <NoHousehold api={api} />;
  return <>{children}</>;
}

/**
 * Travel HQ's own sign-in screens when the server named its methods (Google
 * and/or email + password). Behind Cloudflare Access -- or when the server
 * did not say -- /auth/* is a 404 and the way back in is a reload, which
 * sends Access through its own login.
 */
function SignedOut({ methods }: { methods: SignInMethods | null }) {
  usePageTitle("Sign in");
  if (methods && (methods.google || methods.password || methods.emailCode || methods.passkey)) {
    return (
      <ChunkErrorBoundary>
        <Suspense
          fallback={
            <p className="text-muted" role="status">
              Loading…
            </p>
          }
        >
          <SignInScreen
            methods={methods}
            next={returnPath()}
            initialView={
              typeof window === "undefined" ? "signin" : initialAuthView(window.location.pathname)
            }
          />
        </Suspense>
      </ChunkErrorBoundary>
    );
  }
  return (
    <main className="auth-gate">
      <h1 className="heading-banner">Travel HQ</h1>
      <p className="text-muted">You are signed out.</p>
      <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>
        Reload to sign in
      </button>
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
