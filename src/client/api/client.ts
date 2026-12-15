import type { DecisionGroup } from "../../server/repos/decision.js";
import type { CalendarFeed } from "../../server/repos/calendar-feed.js";
import type { BillingSummary } from "../../shared/billing.js";
import type {
  PasskeyCreationOptionsJson,
  PasskeyRequestOptionsJson,
  SerializedAuthenticationCredential,
  SerializedRegistrationCredential,
} from "../lib/webauthn.js";
import type {
  AuditEntry,
  HouseholdMember,
  Booking,
  BookingStatus,
  Card,
  CardWithPerks,
  CatalogModel,
  ChecklistItem,
  CreateBookingInput,
  CreateCardInput,
  CreatePersonInput,
  CreatePerkInput,
  CreateTripInput,
  DocumentField,
  DraftBooking,
  EmailDeliveryResult,
  UpdateDraftBookingInput,
  HouseholdSettings,
  Identity,
  InboundEmailDetail,
  InboundEmailMetadata,
  ItineraryDay,
  Person,
  PerkWithStatus,
  Trip,
  TripRollup,
  TripSummariesResponse,
  UpdateCardInput,
  UpdateChecklistInput,
  UpdateHouseholdSettingsInput,
  UpdatePersonInput,
  UpdatePerkInput,
  UpdateTripInput,
  UpdateBookingInput,
  ExtractedBooking,
  FileImportResult,
  PendingImportDraft,
  CreateTripFromDraftsInput,
  ImportReviewResult,
  BookingSourceArtifact,
  TripDuplicateGroup,
  TripMember,
  TripMemberRole,
  CollaboratorRole,
  SharingInput,
  TripCollaboratorHousehold,
  TripCollaboratorInvite,
  TripCollaborators,
  TripInvitePreview,
  AccountInvitePreview,
  BookingSubscriptionState,
  NotificationSettingsResponse,
  PushDeviceView,
  TestNotificationResult,
  TimezoneSource,
  UpdateNotificationPreferencesInput,
} from "./types.js";
import { markOffline, markOnline, recordSyncedAt } from "../lib/connectivity.js";
import { offlineCache as defaultOfflineCache, type OfflineCache } from "../lib/offlineCache.js";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /**
     * The server's own `error` string, unprefixed. `message` is for logs and
     * carries the path; this is the sentence the body actually contained.
     * Almost every status maps to a written-here message instead (see
     * lib/errors.ts) — 409 is the exception, where the server knows something
     * the client cannot phrase for itself.
     */
    readonly detail?: string,
    /**
     * The body's `details` field, present only when the server rejected the
     * SHAPE of the request rather than its meaning — a Zod issue list from a
     * route's `safeParse`, or `mapError`'s ZodError branch.
     *
     * Kept as the raw value rather than a boolean so this class stays a
     * faithful mirror of the body it came from; what the difference MEANS is
     * lib/errors.ts's decision, and it is a sharp one: a 400 carrying issues
     * is this app sending the wrong shape (a bug the user cannot act on),
     * while a 400 without them is a repository ValidationError, whose message
     * routes/errors.ts surfaces verbatim precisely so a human can read it.
     */
    readonly details?: unknown,
    /**
     * On a 401 only: how this deployment signs people in ("google" when the
     * app runs its own Google sign-in, "access" behind Cloudflare Access), so
     * the recovery screen offers the right thing.
     */
    readonly signIn?: "google" | "access",
    /** Optional machine-readable error code (e.g. "no_household", "upgrade_required"). */
    readonly code?: string,
    /** On 402 upgrade_required: which Pro feature gated the request. */
    readonly feature?: string,
    /** On a 401 only: which of Travel HQ's own sign-in methods this deployment offers. */
    readonly signInMethods?: SignInMethods,
  ) {
    super(message);
  }
}

export type SignupMode = "invite_only" | "open";

/** Which of Travel HQ's own sign-in methods a deployment offers. */
export type SignInMethods = {
  google: boolean;
  password: boolean;
  emailCode?: boolean;
  passkey?: boolean;
  signupMode?: SignupMode;
};

export function parseSignInMethods(value: unknown): SignInMethods | undefined {
  if (!value || typeof value !== "object") return undefined;
  const v = value as {
    google?: unknown;
    password?: unknown;
    emailCode?: unknown;
    passkey?: unknown;
    signupMode?: unknown;
  };
  if (typeof v.google !== "boolean" || typeof v.password !== "boolean") return undefined;
  return {
    google: v.google,
    password: v.password,
    ...(typeof v.emailCode === "boolean" ? { emailCode: v.emailCode } : {}),
    ...(typeof v.passkey === "boolean" ? { passkey: v.passkey } : {}),
    ...(v.signupMode === "invite_only" || v.signupMode === "open"
      ? { signupMode: v.signupMode }
      : {}),
  };
}

export type PasskeyInfo = {
  id: string;
  name: string;
  credentialId: string;
  backedUp: boolean;
  transports: string[];
  createdAt: string;
  lastUsedAt: string | null;
};

/** You › Sign-in methods. */
export type SignInMethodsInfo = {
  email: string;
  google: { available: boolean; linked: boolean };
  password: { available: boolean; set: boolean; updatedAt: string | null };
  emailCode?: { available: boolean };
  passkeys?: { available: boolean; items: PasskeyInfo[] };
  sessions: Array<{
    id: string;
    current: boolean;
    method: "google" | "password" | "email_code" | "passkey" | null;
    device: string | null;
    createdAt: string;
  }>;
};

/** What a local sign-in step answers on success. */
export type SignedIn = { ok: true; next: string };
export type CheckEmail = { ok: true; email: string };

/**
 * The header that selects which of the caller's households a request acts as
 * (#90). The server only ever honours a household the caller is a confirmed
 * member of; this is a selector, never an authorization.
 */
export const HOUSEHOLD_HEADER = "X-Travel-HQ-Household";

const HOUSEHOLD_STORAGE_KEY = "travelhq.activeHousehold";

/**
 * The active household, shared by every API client in the page and persisted
 * per browser so a reload (or a new tab) stays in the household you chose.
 * Storage failures (private mode, a test environment) degrade to in-memory.
 */
let activeHousehold: string | null = readStoredHousehold();

function readStoredHousehold(): string | null {
  try {
    return globalThis.localStorage?.getItem(HOUSEHOLD_STORAGE_KEY) ?? null;
  } catch {
    return null;
  }
}

export function getActiveHousehold(): string | null {
  return activeHousehold;
}

export function setActiveHousehold(id: string | null): void {
  activeHousehold = id;
  try {
    if (id === null) globalThis.localStorage?.removeItem(HOUSEHOLD_STORAGE_KEY);
    else globalThis.localStorage?.setItem(HOUSEHOLD_STORAGE_KEY, id);
  } catch {
    // In-memory only.
  }
}

let activeUserRole: Identity["role"] | null = null;

export function setOfflineUserRole(role: Identity["role"] | null): void {
  activeUserRole = role;
}

export function getOfflineUserRole(): Identity["role"] | null {
  return activeUserRole;
}

export type ApiConfig = {
  fetch?: typeof globalThis.fetch;
  baseUrl?: string;
  /** Where the active household id comes from; defaults to the shared store above. */
  household?: () => string | null;
  /**
   * Optional IndexedDB cache override. Defaults to the shared browser
   * IndexedDB cache; pass `false` to disable caching completely.
   */
  offlineCache?: OfflineCache | false;
  /** Optional role accessor for confirmation-cache viewer guardrails. */
  userRole?: () => Identity["role"] | null;
};

export type HouseholdEntry = {
  id: string;
  name: string;
  role: "owner" | "admin" | "viewer";
  active: boolean;
};

export type HouseholdInvite = {
  id: string;
  email: string;
  kind: "join_household" | "create_household";
  householdId: string | null;
  householdName: string | null;
  role: "owner" | "admin" | "viewer";
  expiresAt: string;
  acceptedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  status: "pending" | "accepted" | "revoked" | "expired";
};

/** Returned only at creation: the one time the copy-link exists in plaintext. */
export type CreatedHouseholdInvite = HouseholdInvite & {
  url: string;
  emailDelivery?: EmailDeliveryResult;
};

export type InvitedHouseholdMember = HouseholdMember & {
  emailDelivery?: EmailDeliveryResult;
};

export type InvitedTripMember = TripMember & {
  emailDelivery?: EmailDeliveryResult;
};

export function createApi(config: ApiConfig = {}) {
  const doFetch = config.fetch ?? globalThis.fetch;
  const baseUrl = config.baseUrl ?? "";
  const household = config.household ?? getActiveHousehold;
  const cache: OfflineCache | null =
    config.offlineCache === false ? null : (config.offlineCache ?? defaultOfflineCache);
  const getUserRole = config.userRole ?? getOfflineUserRole;

  function cachePartitionKey(): string {
    return household() ?? "__default__";
  }

  /**
   * Attaches X-Travel-HQ-Household once a household is selected. Left
   * untouched otherwise, so a single-household session sends exactly what it
   * always did. Only plain-object headers are ever built in this file.
   */
  function withHousehold(init: RequestInit | undefined): RequestInit | undefined {
    const id = household();
    if (!id) return init;
    return {
      ...init,
      headers: {
        ...((init?.headers as Record<string, string> | undefined) ?? {}),
        [HOUSEHOLD_HEADER]: id,
      },
    };
  }

  async function request<T>(path: string, init?: RequestInit): Promise<T> {
    let res: Response;
    try {
      res = await doFetch(`${baseUrl}${path}`, {
        credentials: "same-origin",
        ...withHousehold(init),
      });
    } catch {
      markOffline();
      throw new ApiError(
        `${path} failed: Offline`,
        0,
        "You are offline.",
        undefined,
        undefined,
        "offline",
      );
    }
    markOnline();
    if (!res.ok) {
      if (res.status === 401) {
        void cache?.clearAll();
      }
      let detail = res.statusText;
      let fromBody: string | undefined;
      let issues: unknown;
      let signIn: "google" | "access" | undefined;
      let code: string | undefined;
      let feature: string | undefined;
      let methods: SignInMethods | undefined;
      try {
        const body = (await res.json()) as {
          error?: string;
          details?: unknown;
          signIn?: unknown;
          code?: unknown;
          feature?: unknown;
          signInMethods?: unknown;
        };
        if (body.error) {
          detail = body.error;
          fromBody = body.error;
        }
        issues = body.details;
        if (body.signIn === "google" || body.signIn === "access") signIn = body.signIn;
        if (typeof body.code === "string") code = body.code;
        if (typeof body.feature === "string") feature = body.feature;
        methods = parseSignInMethods(body.signInMethods);
      } catch {
        // Non-JSON error body; the status line is all we have.
      }
      throw new ApiError(
        `${path} failed: ${detail}`,
        res.status,
        fromBody,
        issues,
        signIn,
        code,
        feature,
        methods,
      );
    }
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  /**
   * Network-first IndexedDB cache for read-only trip/itinerary/traveler data.
   * On success, writes the response keyed by active household ID with a
   * `syncedAt` timestamp. On network failure (status 0, code "offline"), falls
   * back to the cached entry for the active household if one exists.
   */
  async function cachedRead<T>(
    resourceKey: string,
    fetcher: () => Promise<T>,
    partitionOverride?: string,
  ): Promise<T> {
    const partition = partitionOverride ?? cachePartitionKey();
    try {
      const data = await fetcher();
      if (cache) {
        const syncedAt = Date.now();
        await cache.putRecord(partition, resourceKey, data, syncedAt);
        recordSyncedAt(syncedAt);
      }
      return data;
    } catch (err) {
      if (cache && err instanceof ApiError && err.status === 0 && err.code === "offline") {
        const cached = await cache.getRecord<T>(partition, resourceKey);
        if (cached) {
          recordSyncedAt(cached.syncedAt);
          return cached.data;
        }
      }
      throw err;
    }
  }

  async function resolveCachedTrip(partition: string, tripId: string): Promise<Trip | null> {
    if (!cache) return null;
    const direct = await cache.getRecord<Trip>(partition, `trips:get:${tripId}`);
    if (direct?.data) return direct.data;
    const list = await cache.getRecord<Trip[]>(partition, "trips:list");
    return list?.data?.find((t) => t.id === tripId) ?? null;
  }

  const seg = (s: string) => encodeURIComponent(s);

  /**
   * Every write in this client sends the same three things. Writing them out
   * per method is how one of them ends up missing its content-type and being
   * parsed as an empty body by Hono.
   */
  const jsonBody = (method: "POST" | "PUT" | "PATCH", body: unknown): RequestInit => ({
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  return {
    decisions: {
      list: (tripId: string) => request<DecisionGroup[]>(`/api/trips/${seg(tripId)}/decisions`),
      action: (
        tripId: string,
        path: string,
        method: "POST" | "PUT" | "DELETE",
        body: unknown = {},
      ) =>
        request<void>(`/api/trips/${seg(tripId)}/decisions${path}`, {
          method,
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
    },
    calendarFeeds: {
      list: () => request<CalendarFeed[]>("/api/calendar-feeds"),
      create: (body: { label: string; includeConfirmations: boolean }) =>
        request<{ id: string; token: string }>("/api/calendar-feeds", jsonBody("POST", body)),
      revoke: (id: string) =>
        request<void>(`/api/calendar-feeds/${seg(id)}`, {
          method: "DELETE",
          headers: { "content-type": "application/json" },
        }),
    },
    me: () =>
      cachedRead("me", async () => {
        const identity = await request<Identity>("/api/me");
        if (!config.userRole) setOfflineUserRole(identity.role);
        return identity;
      }),
    /**
     * Account-level (#90): every household the signed-in user belongs to.
     * Answers without a household selected -- this is how one gets chosen.
     */
    households: {
      list: () =>
        cachedRead(
          "households:list",
          () => request<HouseholdEntry[]>("/api/households"),
          "__account__",
        ),
      /** Persists the switcher's choice on the server session. */
      select: (householdId: string) =>
        request<HouseholdEntry>("/api/households/active", jsonBody("PUT", { householdId })),
      /** Founds a new household (SIGNUP_MODE=open, or an Instance Admin). */
      create: (name: string) =>
        request<HouseholdEntry>("/api/households", jsonBody("POST", { name })),
    },
    account: {
      signInMethods: () => request<SignInMethodsInfo>("/api/account/sign-in-methods"),
      setPassword: (input: { currentPassword?: string; newPassword: string }) =>
        request<void>("/api/account/password", jsonBody("PUT", input)),
      removePassword: () => request<void>("/api/account/password", { method: "DELETE" }),
      passkeyOptions: () =>
        request<{ challengeId: string; options: PasskeyCreationOptionsJson }>(
          "/api/account/passkeys/options",
          jsonBody("POST", {}),
        ),
      registerPasskey: (input: {
        challengeId: string;
        name?: string;
        credential: SerializedRegistrationCredential;
      }) =>
        request<{ passkey: PasskeyInfo }>("/api/account/passkeys/verify", jsonBody("POST", input)),
      renamePasskey: (id: string, name: string) =>
        request<{ id: string; name: string }>(
          `/api/account/passkeys/${seg(id)}`,
          jsonBody("PATCH", { name }),
        ),
      removePasskey: (id: string) =>
        request<void>(`/api/account/passkeys/${seg(id)}`, { method: "DELETE" }),
      revokeSession: (id: string) =>
        request<void>(`/api/account/sessions/${seg(id)}`, { method: "DELETE" }),
      signOutOtherSessions: () =>
        request<void>("/api/account/sessions/sign-out-others", jsonBody("POST", {})),
      update: (input: { displayName?: string | null; theme?: Identity["theme"] }) =>
        request<{
          userId: string;
          email: string;
          displayName: string | null;
          theme: Identity["theme"];
        }>("/api/account", jsonBody("PATCH", input)),
      invites: {
        preview: (token: string) =>
          request<AccountInvitePreview>(
            "/api/account/invites/preview",
            jsonBody("POST", { token }),
          ),
        redeem: (token: string) =>
          request<{ householdId: string }>(
            "/api/account/invites/redeem",
            jsonBody("POST", { token }),
          ),
      },
    },
    auth: {
      /** Revokes the server session (Travel HQ's own sign-in only). */
      logout: () => request<void>("/auth/logout", { method: "POST" }),
      /** Which sign-in methods this deployment offers; answered while signed out. */
      methods: () => request<SignInMethods>("/auth/methods"),
      login: (input: { email: string; password: string; invite?: string; next?: string }) =>
        request<SignedIn>("/auth/password/login", jsonBody("POST", input)),
      signup: (input: { name?: string; email: string; password: string; invite?: string }) =>
        request<CheckEmail>("/auth/password/signup", jsonBody("POST", input)),
      resendSignup: (email: string) =>
        request<CheckEmail>("/auth/password/signup/resend", jsonBody("POST", { email })),
      verifySignup: (input: { email: string; code: string; next?: string }) =>
        request<SignedIn>("/auth/password/signup/verify", jsonBody("POST", input)),
      forgotPassword: (email: string) =>
        request<CheckEmail>("/auth/password/forgot", jsonBody("POST", { email })),
      resetPassword: (input: {
        email: string;
        code: string;
        password: string;
        invite?: string;
        next?: string;
      }) => request<SignedIn>("/auth/password/reset", jsonBody("POST", input)),
      startEmailCode: (input: { email: string; name?: string; invite?: string; next?: string }) =>
        request<CheckEmail>("/auth/email/start", jsonBody("POST", input)),
      verifyEmailCode: (input: { email: string; code: string; next?: string }) =>
        request<SignedIn>("/auth/email/verify", jsonBody("POST", input)),
      verifyMagicLink: (input: { token: string; next?: string }) =>
        request<SignedIn>("/auth/email/magic", jsonBody("POST", input)),
      passkeyOptions: (input: { invite?: string } = {}) =>
        request<{ challengeId: string; options: PasskeyRequestOptionsJson }>(
          "/auth/passkey/options",
          jsonBody("POST", input),
        ),
      verifyPasskey: (input: {
        challengeId: string;
        credential: SerializedAuthenticationCredential;
        next?: string;
      }) => request<SignedIn>("/auth/passkey/verify", jsonBody("POST", input)),
      /**
       * Starts Google sign-in carrying an invite. The token goes in the JSON
       * body -- never a URL -- and the server answers with Google's URL.
       */
      startInvite: (invite: string, next = "/") =>
        request<{ url: string }>("/auth/google/start", jsonBody("POST", { invite, next })),
    },
    people: {
      list: () => cachedRead("people:list", () => request<Person[]>("/api/people")),
      /**
       * Your own profile, or `undefined` when you have none.
       *
       * The server answers 204 rather than 404 for the empty case, and
       * `request()` maps that to undefined — absence here is an ordinary
       * state, not an error. It means nobody has pre-seeded a person row for
       * your email yet, which is how a shared-trip guest looks: they can
       * reach the household but were never made part of it.
       */
      me: () => request<Person | undefined>("/api/people/me"),
      /**
       * The POST form, kept for the two callers that ask "which traveler am
       * I?" while assigning people. Since the profile work it LINKS an
       * existing row and never creates one, so it too can resolve to
       * undefined — see PersonRepo.ensureCurrentUser.
       */
      ensureMe: () => request<Person | undefined>("/api/people/me", jsonBody("POST", {})),
      reveal: (id: string, field: DocumentField) =>
        request<{ value: string | null }>(
          `/api/people/${seg(id)}/reveal/${seg(field)}`,
          jsonBody("POST", {}),
        ),
      create: (input: CreatePersonInput) => request<Person>("/api/people", jsonBody("POST", input)),
      update: (id: string, input: UpdatePersonInput) =>
        request<Person>(`/api/people/${seg(id)}`, jsonBody("PUT", input)),
    },
    trips: {
      list: () => cachedRead("trips:list", () => request<Trip[]>("/api/trips")),
      summaries: () =>
        cachedRead("trips:summaries", () => request<TripSummariesResponse>("/api/trip-summaries")),
      get: (tripId: string) =>
        cachedRead(`trips:get:${tripId}`, () => request<Trip>(`/api/trips/${seg(tripId)}`)),
      bookings: (tripId: string) =>
        cachedRead(`trips:bookings:${tripId}`, () =>
          request<Booking[]>(`/api/trips/${seg(tripId)}/bookings`),
        ),
      revealConfirmation: async (tripId: string, bookingId: string) => {
        const partition = cachePartitionKey();
        const isViewer = async () => {
          if (getUserRole() === "viewer") return true;
          const trip = await resolveCachedTrip(partition, tripId);
          return trip?.accessRole === "viewer";
        };
        try {
          const result = await request<{ value: string | null }>(
            `/api/trips/${seg(tripId)}/bookings/${seg(bookingId)}/reveal`,
            jsonBody("POST", {}),
          );
          if (cache && result.value !== null && !(await isViewer())) {
            const trip = await resolveCachedTrip(partition, tripId);
            const tripEndDate = trip?.endsOn ?? trip?.startsOn ?? null;
            await cache.putConfirmation(partition, tripId, bookingId, result.value, tripEndDate);
          }
          return result;
        } catch (err) {
          if (
            cache &&
            err instanceof ApiError &&
            err.status === 0 &&
            err.code === "offline" &&
            !(await isViewer())
          ) {
            const cached = await cache.getConfirmation(partition, tripId, bookingId);
            if (cached) {
              recordSyncedAt(cached.syncedAt);
              return { value: cached.value };
            }
          }
          throw err;
        }
      },
      itinerary: (tripId: string, personId?: string) =>
        cachedRead(
          personId ? `trips:itinerary:${tripId}:${personId}` : `trips:itinerary:${tripId}`,
          () =>
            request<ItineraryDay[]>(
              `/api/trips/${seg(tripId)}/itinerary${
                personId ? `?personId=${encodeURIComponent(personId)}` : ""
              }`,
            ),
        ),
      rollup: (tripId: string) =>
        cachedRead(`trips:rollup:${tripId}`, () =>
          request<TripRollup>(`/api/trips/${seg(tripId)}/rollup`),
        ),
      travelers: (tripId: string) =>
        cachedRead(`trips:travelers:${tripId}`, () =>
          request<Person[]>(`/api/trips/${seg(tripId)}/travelers`),
        ),
      create: (input: CreateTripInput) => request<Trip>("/api/trips", jsonBody("POST", input)),
      update: (tripId: string, input: UpdateTripInput) =>
        request<Trip>(`/api/trips/${seg(tripId)}`, jsonBody("PUT", input)),
      uploadPhoto: (tripId: string, file: File) => {
        const form = new FormData();
        form.set("photo", file);
        return request<Trip>(`/api/trips/${seg(tripId)}/photo`, {
          method: "POST",
          body: form,
        });
      },
      delete: (tripId: string) =>
        // No body: the route reads the id from the path and never calls
        // c.req.json(). Sending a content-type here would be a lie.
        request<void>(`/api/trips/${seg(tripId)}`, { method: "DELETE" }),
      addTraveler: (tripId: string, personId: string) =>
        // No body: the route reads both ids from the path and never calls
        // c.req.json(). Sending a content-type here would be a lie.
        request<void>(`/api/trips/${seg(tripId)}/people/${seg(personId)}`, { method: "PUT" }),
      removeTraveler: (tripId: string, personId: string) =>
        request<void>(`/api/trips/${seg(tripId)}/people/${seg(personId)}`, { method: "DELETE" }),
      createBooking: (tripId: string, input: Omit<CreateBookingInput, "tripId">) =>
        request<Booking>(`/api/trips/${seg(tripId)}/bookings`, jsonBody("POST", input)),
      duplicates: (tripId: string) =>
        request<{ groups: TripDuplicateGroup[] }>(`/api/trips/${seg(tripId)}/duplicates`),
      mergeDuplicates: (tripId: string, keepId: string, mergeIds: string[]) =>
        request<Booking>(
          `/api/trips/${seg(tripId)}/duplicates/merge`,
          jsonBody("POST", { keepId, mergeIds }),
        ),
      dismissDuplicates: (tripId: string, bookingIds: string[]) =>
        request<void>(
          `/api/trips/${seg(tripId)}/duplicates/dismiss`,
          jsonBody("POST", { bookingIds }),
        ),
      members: (tripId: string) => request<TripMember[]>(`/api/trips/${seg(tripId)}/members`),
      invite: (tripId: string, email: string, role: TripMemberRole) =>
        request<InvitedTripMember>(
          `/api/trips/${seg(tripId)}/members`,
          jsonBody("POST", { email, role }),
        ),
      removeMember: (tripId: string, userId: string) =>
        request<void>(`/api/trips/${seg(tripId)}/members/${seg(userId)}`, { method: "DELETE" }),
      /** Collaborating households (#96): trip-household owners/admins only. */
      collaborators: (tripId: string) =>
        request<TripCollaborators>(`/api/trips/${seg(tripId)}/collaborators`),
      /** A single-use /trip-invite#<token> link; the token exists only in `url`. */
      createCollaboratorInvite: (tripId: string, role: CollaboratorRole) =>
        request<{ invite: TripCollaboratorInvite; url: string }>(
          `/api/trips/${seg(tripId)}/collaborator-invites`,
          jsonBody("POST", { role }),
        ),
      revokeCollaboratorInvite: (tripId: string, inviteId: string) =>
        request<TripCollaboratorInvite>(
          `/api/trips/${seg(tripId)}/collaborator-invites/${seg(inviteId)}`,
          { method: "DELETE" },
        ),
      setCollaboratorRole: (tripId: string, householdId: string, role: CollaboratorRole) =>
        request<TripCollaboratorHousehold>(
          `/api/trips/${seg(tripId)}/collaborators/${seg(householdId)}`,
          jsonBody("PUT", { role }),
        ),
      /** Remove a collaborating household -- or, with your own household id, leave. */
      removeCollaborator: (tripId: string, householdId: string) =>
        request<void>(`/api/trips/${seg(tripId)}/collaborators/${seg(householdId)}`, {
          method: "DELETE",
        }),
    },
    /**
     * Household trip invites (#96). The token rides ONLY in a JSON body --
     * never a URL -- and redeeming acts for the ACTIVE household.
     */
    tripInvites: {
      preview: (token: string) =>
        request<TripInvitePreview>("/api/trip-invites/preview", jsonBody("POST", { token })),
      redeem: (token: string) =>
        request<{ tripId: string; role: CollaboratorRole }>(
          "/api/trip-invites/redeem",
          jsonBody("POST", { token }),
        ),
    },
    bookings: {
      artifact: (bookingId: string) =>
        request<{ artifact: BookingSourceArtifact | null }>(
          `/api/bookings/${seg(bookingId)}/artifact`,
        ),
      assignPerson: (bookingId: string, personId: string) =>
        request<void>(`/api/bookings/${seg(bookingId)}/people/${seg(personId)}`, { method: "PUT" }),
      unassignPerson: (bookingId: string, personId: string) =>
        request<void>(`/api/bookings/${seg(bookingId)}/people/${seg(personId)}`, {
          method: "DELETE",
        }),
      /** The Private <-> Shared slider (#96). */
      setSharing: (bookingId: string, sharing: SharingInput) =>
        request<Booking>(`/api/bookings/${seg(bookingId)}/sharing`, jsonBody("PUT", sharing)),
      setStatus: (bookingId: string, status: BookingStatus) =>
        request<void>(`/api/bookings/${seg(bookingId)}/status`, jsonBody("PUT", { status })),
      /**
       * Partial edit. The route's schema is `.strict()`, so send only the keys
       * being changed — echoing back a whole `Booking` (with its `id`,
       * `personIds` and MASKED confirmation number) is a 400, deliberately.
       */
      update: (bookingId: string, input: UpdateBookingInput) =>
        request<Booking>(`/api/bookings/${seg(bookingId)}`, jsonBody("PUT", input)),
      geocode: (bookingId: string) =>
        request<Booking>(`/api/bookings/${seg(bookingId)}/geocode`, { method: "POST" }),
      remove: (bookingId: string) =>
        // No body: the route reads the id from the path and never calls
        // c.req.json(). Sending a content-type here would be a lie.
        request<void>(`/api/bookings/${seg(bookingId)}`, { method: "DELETE" }),
    },
    cards: {
      list: () => request<CardWithPerks[]>("/api/cards"),
      create: (input: CreateCardInput) => request<Card>("/api/cards", jsonBody("POST", input)),
      update: (id: string, input: UpdateCardInput) =>
        request<Card>(`/api/cards/${seg(id)}`, jsonBody("PUT", input)),
      remove: (id: string) => request<void>(`/api/cards/${seg(id)}`, { method: "DELETE" }),
      createPerk: (cardId: string, input: CreatePerkInput) =>
        request<PerkWithStatus>(`/api/cards/${seg(cardId)}/perks`, jsonBody("POST", input)),
      updatePerk: (cardId: string, perkId: string, input: UpdatePerkInput) =>
        request<PerkWithStatus>(
          `/api/cards/${seg(cardId)}/perks/${seg(perkId)}`,
          jsonBody("PUT", input),
        ),
      removePerk: (cardId: string, perkId: string) =>
        request<void>(`/api/cards/${seg(cardId)}/perks/${seg(perkId)}`, { method: "DELETE" }),
      setPerkUsed: (cardId: string, perkId: string, used: boolean) =>
        request<void>(
          `/api/cards/${seg(cardId)}/perks/${seg(perkId)}/used`,
          jsonBody("PUT", { used }),
        ),
    },
    checklist: {
      list: (tripId?: string) =>
        request<ChecklistItem[]>(`/api/checklist${tripId ? `?tripId=${seg(tripId)}` : ""}`),
      create: (input: {
        tripId: string;
        label: string;
        personId?: string;
        dueOn?: string;
        /** The radar's reminder: idempotent per booking deadline (200 on repeat). */
        cancelReminderBookingId?: string;
        /** The deadline the radar showed; 409 if the booking's has since changed. */
        expectedCancelBy?: string;
      }) =>
        request<ChecklistItem>("/api/checklist", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(input),
        }),
      update: (id: string, input: UpdateChecklistInput) =>
        request<ChecklistItem>(`/api/checklist/${seg(id)}`, jsonBody("PUT", input)),
      remove: (id: string) => request<void>(`/api/checklist/${seg(id)}`, { method: "DELETE" }),
      setDone: (id: string, done: boolean) =>
        request<void>(`/api/checklist/${seg(id)}/done`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ done }),
        }),
    },
    settings: {
      aiUsage: () =>
        request<{
          monthly: number;
          daily: number;
          month: string;
          monthlyLimit: number;
          dailyLimit: number;
        }>("/api/settings/ai-usage"),
      regenerateForwardAddress: () =>
        request<HouseholdSettings>(
          "/api/settings/forward-address/regenerate",
          jsonBody("POST", {}),
        ),
      get: () => request<HouseholdSettings>("/api/settings"),
      update: (input: UpdateHouseholdSettingsInput) =>
        request<HouseholdSettings>("/api/settings", jsonBody("PUT", input)),
      testExtraction: (input: { subject?: string; from?: string; text: string }) =>
        request<{ bookings: ExtractedBooking[] } | { error: string }>(
          "/api/settings/extraction-test",
          jsonBody("POST", input),
        ),
      aiModels: () =>
        request<{ models: CatalogModel[]; error?: string }>("/api/settings/ai-models"),
    },
    inboundEmails: {
      list: () => request<InboundEmailMetadata[]>("/api/inbound-emails"),
      get: (id: string) => request<InboundEmailDetail>(`/api/inbound-emails/${seg(id)}`),
    },
    /**
     * Per-user notification settings (issue #61). Not household settings: none
     * of this is behind the household-writer gate, because every row it
     * touches is keyed by the authenticated user, and a shared-trip account —
     * a household viewer — must be able to register its own phone.
     */
    notifications: {
      /** Preferences, stored timezone, and the VAPID applicationServerKey. */
      preferences: () => request<NotificationSettingsResponse>("/api/notifications/preferences"),
      /** Partial: send only the keys being changed. Returns the whole state. */
      update: (input: UpdateNotificationPreferencesInput) =>
        request<NotificationSettingsResponse>(
          "/api/notifications/preferences",
          jsonBody("PUT", input),
        ),
      /**
       * `source: "device"` is the automatic report and is IGNORED by the
       * server when a manual pin is set — the response carries the pin that
       * won, so the caller should use what comes back rather than what it
       * sent. `timezone: null` clears the zone and the pin together, which is
       * how "use my device's timezone" resets.
       */
      setTimezone: (timezone: string | null, source: TimezoneSource) =>
        request<NotificationSettingsResponse>(
          "/api/notifications/timezone",
          jsonBody("PUT", { timezone, source }),
        ),
      devices: () => request<{ devices: PushDeviceView[] }>("/api/notifications/subscriptions"),
      /** Takes `PushSubscription.toJSON()` verbatim. Upserted on the endpoint. */
      registerDevice: (subscription: unknown) =>
        request<{ device: PushDeviceView }>(
          "/api/notifications/subscriptions",
          jsonBody("POST", subscription),
        ),
      removeDevice: (id: string) =>
        // No body: the route reads the id from the path and never calls
        // c.req.json(). Sending a content-type here would be a lie.
        request<void>(`/api/notifications/subscriptions/${seg(id)}`, { method: "DELETE" }),
      /**
       * Sends one push to every registered device, right now, and answers per
       * device. `error` (with no results) is the honest 200 for "push is not
       * configured on this server" or "no device is registered".
       */
      test: () =>
        request<{ results: TestNotificationResult[]; error?: string }>(
          "/api/notifications/test",
          jsonBody("POST", {}),
        ),
      /** Whether this account hears about one booking, and why. */
      forBooking: (bookingId: string) =>
        request<BookingSubscriptionState>(`/api/bookings/${seg(bookingId)}/notification`),
      /** `null` clears the explicit choice and falls back to the implicit one. */
      setBooking: (bookingId: string, subscribed: boolean | null) =>
        request<BookingSubscriptionState>(
          `/api/bookings/${seg(bookingId)}/notification`,
          jsonBody("PUT", { subscribed }),
        ),
      setTrip: (tripId: string, subscribed: boolean | null) =>
        request<void>(`/api/trips/${seg(tripId)}/notification`, jsonBody("PUT", { subscribed })),
    },
    audit: {
      /**
       * Owner-only; 403 for everyone else, which Settings treats as "this
       * panel isn't for you" rather than an error. Returns the identifiers of
       * what was revealed — never the revealed values.
       */
      reveals: () => request<AuditEntry[]>("/api/audit/reveals"),
      /**
       * The rolling household activity log, newest first, one keyset page at
       * a time. Open to everyone — what you SEE is the server's decision: an
       * owner reads the household's history, anyone else reads only the
       * entries they are the actor or the subject of, so "who edited my
       * passport number?" is always answerable about your own record.
       *
       * `cursor` is opaque and comes from the previous page's `nextCursor`;
       * a null `nextCursor` means the end. It is not authorization — the
       * server scopes and filters regardless of what is passed.
       */
      activity: (options: { limit?: number; cursor?: string } = {}) => {
        const query = new URLSearchParams();
        if (options.limit !== undefined) query.set("limit", String(options.limit));
        if (options.cursor) query.set("cursor", options.cursor);
        const suffix = query.size > 0 ? `?${query}` : "";
        return request<{ entries: AuditEntry[]; nextCursor: string | null }>(
          `/api/audit/activity${suffix}`,
        );
      },
    },
    household: {
      members: () => request<HouseholdMember[]>("/api/household/members"),
      /**
       * Owner-only. Creates the person row that CONSTITUTES membership, plus
       * the account and the household_member row, in one batch. Idempotent:
       * re-inviting an address returns the existing member and leaves their
       * stored role alone, so a re-invite can never silently demote somebody.
       *
       * It does not send anything. Cloudflare Access decides who may sign in
       * at all, and an address that Access does not admit reaches a login
       * wall rather than the app — the UI has to say so or this looks broken.
       */
      invite: (input: { email: string; role: "admin" | "viewer"; displayName?: string }) =>
        request<InvitedHouseholdMember>("/api/household/members", jsonBody("POST", input)),
      /** Owner-only. Takes the ACCOUNT id, not the person id. */
      setRole: (userId: string, role: "admin" | "viewer") =>
        request<HouseholdMember>(
          `/api/household/members/${seg(userId)}/role`,
          jsonBody("PUT", { role }),
        ),
      /** Owner-only; the server refuses to remove the last owner. */
      removeMember: (userId: string) =>
        request<void>(`/api/household/members/${seg(userId)}`, { method: "DELETE" }),
      current: () => request<{ id: string; name: string }>("/api/household"),
      /** Owner-only. */
      rename: (name: string) =>
        request<{ id: string; name: string }>("/api/household", jsonBody("PATCH", { name })),
      /** Owner-only and irreversible; `confirmName` must equal the current name. */
      remove: (confirmName: string) =>
        request<void>("/api/household", {
          method: "DELETE",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ confirmName }),
        }),
      /** Owner-only copy-link invites (#85). */
      invites: {
        list: () => request<HouseholdInvite[]>("/api/household/invites"),
        create: (input: {
          email: string;
          role: "admin" | "viewer";
          addToRoster?: boolean;
          displayName?: string;
        }) => request<CreatedHouseholdInvite>("/api/household/invites", jsonBody("POST", input)),
        revoke: (inviteId: string) =>
          request<HouseholdInvite>(`/api/household/invites/${seg(inviteId)}`, { method: "DELETE" }),
      },
    },
    /** Instance Admin invites for founding new households (#92). */
    admin: {
      invites: {
        list: () => request<HouseholdInvite[]>("/api/admin/invites"),
        create: (input: { email: string; householdName?: string }) =>
          request<CreatedHouseholdInvite>("/api/admin/invites", jsonBody("POST", input)),
        revoke: (inviteId: string) =>
          request<HouseholdInvite>(`/api/admin/invites/${seg(inviteId)}`, { method: "DELETE" }),
      },
    },
    imports: {
      pending: () => request<PendingImportDraft[]>("/api/imports/pending"),
      accept: (draftIds: string[], tripId: string, allowDuplicates = false) =>
        request<ImportReviewResult>(
          "/api/imports/accept",
          // The key is omitted rather than sent as false, so the ordinary
          // accept is byte-identical to what it was before the guard existed.
          jsonBody("POST", {
            draftIds,
            tripId,
            ...(allowDuplicates ? { allowDuplicates: true } : {}),
          }),
        ),
      createTrip: (input: CreateTripFromDraftsInput) =>
        request<ImportReviewResult>("/api/imports/create-trip", jsonBody("POST", input)),
      dismiss: (draftIds: string[]) =>
        request<{ dismissedDraftIds: string[] }>(
          "/api/imports/dismiss",
          jsonBody("POST", { draftIds }),
        ),
      /**
       * Correct a draft in the queue, before it becomes a booking. The
       * response is the stored draft; the caller reloads the queue, because
       * an edit can change which trip is suggested and what the draft looks
       * like a duplicate of — see the route's own note.
       */
      updateDraft: (draftId: string, patch: UpdateDraftBookingInput) =>
        request<DraftBooking>(`/api/imports/drafts/${seg(draftId)}`, jsonBody("PATCH", patch)),
      file: (file: File) => {
        const form = new FormData();
        form.set("file", file);
        return request<FileImportResult>("/api/imports/file", {
          method: "POST",
          // The browser owns the multipart boundary; setting content-type
          // manually here would produce an unreadable request.
          body: form,
        });
      },
      reextract: (inboundEmailId: string) =>
        request<FileImportResult>(
          `/api/imports/${seg(inboundEmailId)}/reextract`,
          jsonBody("POST", {}),
        ),
    },
    billing: {
      get: () => request<BillingSummary>("/api/billing"),
      checkout: (opts?: { returnTo?: string }) =>
        request<{ url: string }>(
          "/api/billing/checkout",
          jsonBody("POST", opts?.returnTo ? { returnTo: opts.returnTo } : {}),
        ),
      portal: () => request<{ url: string }>("/api/billing/portal", jsonBody("POST", {})),
    },
  };
}

export const api = createApi();
