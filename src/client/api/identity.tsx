import {
  Fragment,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import type { ReactNode } from "react";
import {
  ApiError,
  api as defaultApi,
  getActiveHousehold,
  setActiveHousehold,
  setOfflineUserRole,
} from "./client.js";
import type { HouseholdEntry, SignInMethods } from "./client.js";
import type { Identity } from "./types.js";
import { applyTheme } from "../lib/theme.js";
import { DEFAULT_THEME_ID, isThemeId } from "../../shared/themes.js";
import { clearOfflineCache, offlineCache } from "../lib/offlineCache.js";
import { setLastSyncedAt } from "../lib/connectivity.js";
import { prefetchUpcomingTrips, resetPrefetchState } from "../lib/offlinePrefetch.js";

const IdentityContext = createContext<Identity | null>(null);

/**
 * Where the session stands, for the screens that are not ordinary pages:
 *  - `signedOut`: /api/me answered 401 -- no (or an expired) session.
 *  - `noHousehold`: signed in, but a member of no household (403 no_household).
 */
export type AuthStatus = "loading" | "ready" | "signedOut" | "noHousehold";

export type HouseholdState = {
  status: AuthStatus;
  /** From a 401: how to sign back in. Null until a 401 says otherwise. */
  signIn: "google" | "access" | null;
  /**
   * From a 401: which of Travel HQ's own sign-in methods to offer. Null
   * behind Cloudflare Access (or when the server did not say) -- the
   * recovery there is a reload.
   */
  signInMethods: SignInMethods | null;
  households: HouseholdEntry[];
  activeHouseholdId: string | null;
  /**
   * Switches the active household. Every API call from then on carries the
   * new X-Travel-HQ-Household, and the whole tree below the provider is
   * remounted (keyed by household) so no page keeps state fetched for the
   * previous one.
   */
  switchHousehold: (id: string) => Promise<void>;
};

const HouseholdContext = createContext<HouseholdState>({
  status: "loading",
  signIn: null,
  signInMethods: null,
  households: [],
  activeHouseholdId: null,
  switchHousehold: async () => {},
});

export function useHouseholds(): HouseholdState {
  return useContext(HouseholdContext);
}

/**
 * Chooses which household to act as: a remembered choice that is still a
 * membership, else the one the server marks active (session choice or sole
 * membership), else the first. Exported for tests.
 */
export function chooseHousehold(
  households: HouseholdEntry[],
  remembered: string | null,
): string | null {
  if (remembered && households.some((h) => h.id === remembered)) return remembered;
  return households.find((h) => h.active)?.id ?? households[0]?.id ?? null;
}
const TripRoleContext = createContext<"viewer" | "editor" | "owner" | null>(null);

export function useIdentity(): Identity | null {
  return useContext(IdentityContext);
}

/**
 * Whether to offer a reveal affordance at all. The reveal endpoints return
 * 403 for `viewer`, so showing one to a viewer is an affordance that can only
 * ever fail.
 *
 * Unknown identity (still loading, or /api/me itself failed) fails OPEN, and
 * deliberately: this governs presentation only, and the server is the thing
 * that actually enforces the rule. Failing closed would hide a working button
 * from an owner for as long as the request is in flight.
 */
export function useCanReveal(): boolean {
  const tripRole = useContext(TripRoleContext);
  const identity = useIdentity();
  if (tripRole) return tripRole !== "viewer";
  return identity?.role !== "viewer";
}

/**
 * Whether to offer a write affordance at all (toggling a checklist item,
 * editing a booking, ...). Every mutating repo method throws ForbiddenError
 * for `viewer`, so a button that can only 403 is the same false offer
 * `useCanReveal` exists to avoid — see MaskedValue.
 *
 * Unknown identity fails OPEN for the same reason as useCanReveal: this
 * governs presentation only, the server enforces the rule, and failing
 * closed would hide a working control from an owner while /api/me is still
 * in flight.
 */
export function useCanWrite(): boolean {
  const tripRole = useContext(TripRoleContext);
  const identity = useIdentity();
  if (tripRole) return tripRole !== "viewer";
  return identity?.role !== "viewer";
}

/**
 * Whether server-side geocoding is configured for this deployment. Fails
 * closed (hidden while loading or when unset) because geocoding is opt-in and
 * showing a Retry button when disabled would only return 503.
 */
export function useGeocodingEnabled(): boolean {
  return useIdentity()?.geocodingEnabled === true;
}

export function TripRoleBoundary({
  role,
  children,
}: {
  role: "viewer" | "editor" | "owner";
  children: ReactNode;
}) {
  return <TripRoleContext.Provider value={role}>{children}</TripRoleContext.Provider>;
}

type ProviderApi = Pick<typeof defaultApi, "me"> &
  Partial<Pick<typeof defaultApi, "households" | "trips" | "people">>;

export function IdentityProvider({
  api = defaultApi,
  children,
}: {
  /**
   * `households` is optional so a test can supply just `me`; without it the
   * provider skips household resolution and behaves as it always did.
   */
  api?: ProviderApi;
  children: ReactNode;
}) {
  const [identity, setIdentity] = useState<Identity | null>(null);
  const [status, setStatus] = useState<AuthStatus>("loading");
  const [signIn, setSignIn] = useState<"google" | "access" | null>(null);
  const [signInMethods, setSignInMethods] = useState<SignInMethods | null>(null);
  const signedOut = useCallback((err: ApiError) => {
    setOfflineUserRole(null);
    setLastSyncedAt(null);
    resetPrefetchState();
    void clearOfflineCache();
    setSignIn(err.signIn ?? null);
    // An older server says only "google": Google sign-in, nothing else.
    setSignInMethods(
      err.signInMethods ?? (err.signIn === "google" ? { google: true, password: false } : null),
    );
    setStatus("signedOut");
  }, []);
  const [households, setHouseholds] = useState<HouseholdEntry[]>([]);
  const [activeHouseholdId, setActiveId] = useState<string | null>(getActiveHousehold());
  // With no remembered choice and a households API, hold the tree back until
  // one is chosen: otherwise every page fires its first requests with no
  // header, and a two-household account gets a screen of 401s.
  const [resolved, setResolved] = useState<boolean>(
    !api.households || getActiveHousehold() !== null,
  );

  const loadIdentity = useCallback(
    (isCancelled: () => boolean) =>
      api.me().then(
        (me) => {
          if (isCancelled()) return;
          setIdentity(me);
          setOfflineUserRole(me.role);
          if (me.theme !== undefined) {
            applyTheme(isThemeId(me.theme) ? me.theme : DEFAULT_THEME_ID);
          }
          setStatus("ready");
        },
        (err: unknown) => {
          if (isCancelled()) return;
          // Not surfaced as an error here on purpose: every data-fetching
          // page reports its own failure, and Home's error panel is far more
          // useful than a nav chip. These two states get their own screens.
          if (err instanceof ApiError && err.status === 401) signedOut(err);
          else if (err instanceof ApiError && err.status === 403 && err.detail === "No household")
            setStatus("noHousehold");
        },
      ),
    [api, signedOut],
  );

  useEffect(() => {
    let cancelled = false;
    const isCancelled = () => cancelled;
    (async () => {
      if (api.households) {
        try {
          const list = await api.households.list();
          if (cancelled) return;
          setHouseholds(list);
          const chosen = chooseHousehold(list, getActiveHousehold());
          if (chosen !== getActiveHousehold()) setActiveHousehold(chosen);
          setActiveId(chosen);
          if (list.length === 0) setStatus("noHousehold");
        } catch (err) {
          if (cancelled) return;
          if (err instanceof ApiError && err.status === 401) {
            signedOut(err);
            setResolved(true);
            return;
          }
          // Any other failure: fall through and let /api/me decide.
        } finally {
          if (!cancelled) setResolved(true);
        }
      }
      await loadIdentity(isCancelled);
    })();
    return () => {
      cancelled = true;
    };
  }, [api, loadIdentity, signedOut]);

  useEffect(() => {
    let cancelled = false;
    const partition = activeHouseholdId ?? "__default__";
    void offlineCache.getLatestSyncedAt(partition).then((syncedAt) => {
      if (!cancelled) setLastSyncedAt(syncedAt);
    });
    return () => {
      cancelled = true;
    };
  }, [activeHouseholdId]);

  useEffect(() => {
    if (status !== "ready" || !api.trips || !api.people) return;
    const prefetchApi = { trips: api.trips, people: api.people };
    void prefetchUpcomingTrips(prefetchApi, { householdId: activeHouseholdId });
    const onOnline = () => {
      void prefetchUpcomingTrips(prefetchApi, { householdId: activeHouseholdId, force: true });
    };
    window.addEventListener("online", onOnline);
    return () => {
      window.removeEventListener("online", onOnline);
    };
  }, [status, api, activeHouseholdId]);

  const switchHousehold = useCallback(
    async (id: string) => {
      if (!households.some((h) => h.id === id)) return;
      setActiveHousehold(id);
      setActiveId(id);
      setIdentity(null);
      setOfflineUserRole(null);
      // Persist on the session too, so a new tab opens here. Best-effort:
      // the header already scopes every request from this tab.
      await api.households?.select(id).catch(() => undefined);
      await loadIdentity(() => false);
    },
    [api, households, loadIdentity],
  );

  const householdState = useMemo<HouseholdState>(
    () => ({ status, signIn, signInMethods, households, activeHouseholdId, switchHousehold }),
    [status, signIn, signInMethods, households, activeHouseholdId, switchHousehold],
  );

  return (
    <HouseholdContext.Provider value={householdState}>
      <IdentityContext.Provider value={identity}>
        {/* Keyed by household: switching remounts every page, so nothing
            fetched for the previous household survives into the next. */}
        {resolved && <Fragment key={activeHouseholdId ?? "none"}>{children}</Fragment>}
      </IdentityContext.Provider>
    </HouseholdContext.Provider>
  );
}
