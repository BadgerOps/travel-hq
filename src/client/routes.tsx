import type { ReactNode } from "react";
import { Redirect, Route, Switch } from "wouter";
import { Home } from "./pages/Home.js";
import { Trips } from "./pages/Trips.js";
import { TripDetail } from "./pages/TripDetail.js";
import { Checklist } from "./pages/Checklist.js";
import { Me } from "./pages/Me.js";
import { Audit } from "./pages/Audit.js";
import { Cards } from "./pages/Cards.js";
import { CardsComingSoon } from "./pages/CardsComingSoon.js";
import { Import } from "./pages/Import.js";
import { Settings } from "./pages/Settings.js";
import { CARDS_OPTIMIZER_ENABLED } from "./lib/features.js";
import { usePageTitle } from "./lib/usePageTitle.js";
import { TRIP_INVITE_PATH, TripInviteLanding } from "./components/TripInviteLanding.js";
import { useHouseholds } from "./api/identity.js";

function PageTitle({ title, children }: { title: string; children: ReactNode }) {
  usePageTitle(title);
  return <>{children}</>;
}

function TripInviteRoute({ token }: { token: string | null }) {
  const { households, activeHouseholdId } = useHouseholds();
  const active =
    households.find((h) => h.id === activeHouseholdId) ?? households.find((h) => h.active);
  return <TripInviteLanding token={token} householdName={active?.name ?? null} />;
}

/**
 * Every route in the app.
 *
 * Split out of main.tsx so it can be MOUNTED BY A TEST. main.tsx is a
 * bootstrap module — it calls `createRoot` on an element only index.html has,
 * registers the service worker and starts the timezone reporter, all at import
 * time — so importing it from a test runs all of that instead of the routing.
 * Which meant the redirect below, the one piece of routing with actual
 * behaviour rather than a one-to-one mapping, was the only thing in the file
 * that could not be asserted. It is here so it can be.
 */
export function AppRoutes({ tripInviteToken = null }: { tripInviteToken?: string | null } = {}) {
  return (
    <Switch>
      {/* #96: a household trip invite. The token was read from the #fragment
          (and wiped from history) by main.tsx before anything rendered. */}
      <Route path={TRIP_INVITE_PATH}>{() => <TripInviteRoute token={tripInviteToken} />}</Route>
      {/* Home, Trips, Me, Audit and the rest all take optional props
          (api/today/…) for testing; the real mount uses the defaults — the
          module singleton and the actual clock — so each is wired via a thunk
          rather than `component={Home}`, which would hand it wouter's
          RouteComponentProps instead. */}
      <Route
        path="/"
        component={() => (
          <PageTitle title="Today">
            <Home />
          </PageTitle>
        )}
      />
      <Route
        path="/trips"
        component={() => (
          <PageTitle title="Trips">
            <Trips />
          </PageTitle>
        )}
      />
      <Route path="/trips/:id">{(params) => <TripDetail id={params.id!} />}</Route>
      <Route
        path="/checklist"
        component={() => (
          <PageTitle title="Checklist">
            <Checklist />
          </PageTitle>
        )}
      />
      <Route
        path="/me"
        component={() => (
          <PageTitle title="You">
            <Me />
          </PageTitle>
        )}
      />
      <Route
        path="/audit"
        component={() => (
          <PageTitle title="Activity">
            <Audit />
          </PageTitle>
        )}
      />
      {/* /people is gone: the roster it used to be is now a section of
          Settings, and everything personal about it lives on /me. The route
          stays as a redirect rather than falling through to "Not found"
          because it is bookmarkable, is what an older home-screen shortcut
          points at, and is still what a couple of empty states tell people to
          go and do. `replace` so the back button returns to wherever they came
          from instead of bouncing off the redirect again. The hash lands them
          on the members section rather than the top of a long page. */}
      <Route path="/people">
        <Redirect to="/settings#members" replace />
      </Route>
      <Route
        path="/cards"
        component={() => (
          <PageTitle title="Cards">
            {CARDS_OPTIMIZER_ENABLED ? <Cards /> : <CardsComingSoon />}
          </PageTitle>
        )}
      />
      <Route
        path="/import"
        component={() => (
          <PageTitle title="Import">
            <Import />
          </PageTitle>
        )}
      />
      <Route
        path="/extractions"
        component={() => (
          <PageTitle title="Email extractions">
            <Import initialTab="extractions" />
          </PageTitle>
        )}
      />
      <Route
        path="/settings"
        component={() => (
          <PageTitle title="Settings">
            <Settings />
          </PageTitle>
        )}
      />
      <Route>
        <PageTitle title="Not found">
          <h1 className="heading-page">Not found</h1>
        </PageTitle>
      </Route>
    </Switch>
  );
}
