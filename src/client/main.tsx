import React from "react";
// styles.css is the base sheet: every page/component stylesheet builds on its
// primitives (.booking-row, .seg, .card, …) and must come AFTER it in the
// bundle to win the cascade. Vite orders CSS by module graph position, so this
// import has to sit before any component import — moving it below them puts
// the base sheet last and silently overrides page-level media-query rules
// (e.g. trip.css's mobile .booking-main drop).
import "./styles.css";
import "./themes.css";
import { initTheme } from "./lib/theme.js";

initTheme();
import { createRoot } from "react-dom/client";
import { IconContext } from "@phosphor-icons/react";
import { Shell } from "./components/Shell.js";
import { AuthGate } from "./components/AuthGate.js";
import { ChunkErrorBoundary } from "./components/ChunkErrorBoundary.js";
import { INVITE_PATH, clearPendingInvite, takeInviteToken } from "./lib/invite-token.js";
import { MAGIC_SIGNIN_PATH, takeMagicSignInToken } from "./lib/magic-signin-token.js";
import { AppRoutes } from "./routes.js";
import { TRIP_INVITE_PATH, takeTripInviteToken } from "./lib/trip-invite-token.js";
import { IdentityProvider, useIdentity } from "./api/identity.js";
import { BillingProvider } from "./api/billing.js";
import { api } from "./api/client.js";
import { createTimezoneReporter, ensureServiceWorker } from "./lib/push.js";

const InviteLanding = React.lazy(() =>
  import("./components/InviteLanding.js").then((m) => ({ default: m.InviteLanding })),
);
const MagicSignInLanding = React.lazy(() =>
  import("./components/auth/MagicSignInLanding.js").then((m) => ({
    default: m.MagicSignInLanding,
  })),
);

function ShellWithIdentity({ children }: { children: React.ReactNode }) {
  React.useEffect(() => {
    clearPendingInvite();
  }, []);
  return <Shell identity={useIdentity()}>{children}</Shell>;
}

function App() {
  return (
    <IdentityProvider>
      <AuthGate>
        <BillingProvider>
          <ShellWithIdentity>
            <AppRoutes tripInviteToken={tripInviteToken} />
          </ShellWithIdentity>
        </BillingProvider>
      </AuthGate>
    </IdentityProvider>
  );
}

// An invite link is /invite#<token>. Taken (and wiped from history) once,
// here, before anything renders or any request is made.
const onInvitePage = window.location.pathname === INVITE_PATH;
const inviteToken = onInvitePage ? takeInviteToken() : null;
// A one-time magic sign-in link is /magic-signin#<token>: same rule.
const onMagicSignInPage = window.location.pathname === MAGIC_SIGNIN_PATH;
const magicSignIn = onMagicSignInPage ? takeMagicSignInToken() : { token: null, next: "/" };
// A household trip invite (#96) is /trip-invite#<token>: same rule. Unlike an
// account invite it renders INSIDE the signed-in app -- it is accepted for
// the active household, by one of its owners.
const tripInviteToken =
  window.location.pathname === TRIP_INVITE_PATH ? takeTripInviteToken() : null;

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <IconContext.Provider value={{ "aria-hidden": true, focusable: "false" }}>
      {onInvitePage ? (
        <ChunkErrorBoundary>
          <React.Suspense
            fallback={
              <p className="text-muted" role="status">
                Loading…
              </p>
            }
          >
            <InviteLanding token={inviteToken} />
          </React.Suspense>
        </ChunkErrorBoundary>
      ) : onMagicSignInPage ? (
        <ChunkErrorBoundary>
          <React.Suspense
            fallback={
              <p className="text-muted" role="status">
                Loading…
              </p>
            }
          >
            <MagicSignInLanding token={magicSignIn.token} next={magicSignIn.next} />
          </React.Suspense>
        </ChunkErrorBoundary>
      ) : (
        <App />
      )}
    </IconContext.Provider>
  </React.StrictMode>,
);

// PROD-only so dev HMR never fights a cached shell. The registration itself is
// memoized by ensureServiceWorker(), so the "Enable notifications" button in
// Settings — which needs the ServiceWorkerRegistration to call
// pushManager.subscribe() — shares this one rather than racing a second
// registration of the same script. (In dev nothing is registered until that
// button is actually pressed.)
if ("serviceWorker" in navigator && import.meta.env.PROD) {
  ensureServiceWorker().catch(() => {});
}

/**
 * Tell the server where this device is, on open and on every return to the
 * foreground.
 *
 * The second half is the point. A session that was opened in Boise and
 * survives in a background tab through a flight to Amsterdam would otherwise
 * keep reporting Boise until the tab was closed — and the daily digest fires
 * at a LOCAL wall clock, so it would arrive at 08:00 in a timezone the reader
 * left yesterday. `visibilitychange` is the one event that fires when someone
 * takes their phone off airplane mode and opens the app at the gate.
 *
 * Sent as `source: "device"`, which the server refuses to let overwrite a
 * `manual` pin — so someone who deliberately set their zone keeps it through
 * every layover. The reporter itself only posts when the zone actually
 * differs; see createTimezoneReporter.
 */
if (!onInvitePage && !onMagicSignInPage) {
  const reportTimezone = createTimezoneReporter(api);
  void reportTimezone();
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void reportTimezone();
  });
}
