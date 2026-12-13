import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Link, useLocation } from "wouter";
import { api as defaultApi } from "../api/client.js";
import { useHouseholds } from "../api/identity.js";
import {
  Check,
  CheckSquare,
  CloudSlash,
  GearSix,
  House,
  HouseLine,
  Moon,
  PaperPlaneTilt,
  SuitcaseRolling,
  Sun,
  TrayArrowDown,
  UserCircle,
} from "@phosphor-icons/react";
import { applyTheme, useTheme } from "../lib/theme.js";
import { CARDS_OPTIMIZER_ENABLED } from "../lib/features.js";
import { LiveAnnouncerProvider } from "./LiveAnnouncer.js";
import { SrOnly } from "./SrOnly.js";
import { formatSyncedAgo, setLastSyncedAt, useConnectivity } from "../lib/connectivity.js";
import { clearOfflineCache } from "../lib/offlineCache.js";
import { resetPrefetchState } from "../lib/offlinePrefetch.js";
import { setOfflineUserRole } from "../api/client.js";

/* `householdWide` marks the destinations that are about EVERYONE's data, and
   an invite-only viewer is filtered out of them below.

   "You" deliberately carries no such flag. /me is the one page that is only
   ever about the person looking at it — their own details, their own
   documents, their own notification settings — so a viewer needs it more than
   anybody, not less. Marking it householdWide would lock the single page built
   for them out of the only navigation they have. The roster that used to live
   at /people is householdWide, and is now a section of /settings. */
const NAV = [
  { href: "/", label: "Today" },
  { href: "/trips", label: "Trips" },
  { href: "/checklist", label: "Checklist" },
  { href: "/me", label: "You" },
  { href: "/cards", label: "Cards", householdWide: true, comingSoon: !CARDS_OPTIMIZER_ENABLED },
  { href: "/settings", label: "Settings", householdWide: true },
];

export function Shell({
  children,
  identity,
  api = defaultApi,
}: {
  children: ReactNode;
  /**
   * From `GET /api/me`; null/undefined until it resolves. Typed structurally
   * rather than importing `Identity` so a test can pass the minimum; the real
   * `Identity` satisfies this shape.
   */
  identity?: { email: string; role: string; displayName?: string | null; authMode?: string } | null;
  /** Test seam for sign-out and theme sync. */
  api?: {
    auth: Pick<(typeof defaultApi)["auth"], "logout"> & Partial<(typeof defaultApi)["auth"]>;
    account?: Partial<(typeof defaultApi)["account"]>;
  };
}) {
  const [location] = useLocation();
  const sharedOnly = identity?.role === "viewer";
  const themeId = useTheme();
  const nextTheme = themeId === "dark" ? "light" : "dark";
  const mainRef = useRef<HTMLElement>(null);
  const { online, lastSyncedAt } = useConnectivity();
  const syncedAgo = formatSyncedAgo(lastSyncedAt);

  function toggleTheme() {
    applyTheme(nextTheme);
    void api.account?.update?.({ theme: nextTheme }).catch(() => undefined);
  }

  return (
    <LiveAnnouncerProvider>
      {/* biome-ignore lint/a11y/useValidAnchor: skip link targets #main-content and focuses it programmatically without mutating route hashes */}
      <a
        href="#main-content"
        className="skip-link"
        onClick={(e) => {
          e.preventDefault();
          mainRef.current?.focus();
        }}
      >
        Skip to main content
      </a>

      <header className="top-bar">
        <Link
          href="/"
          className="nav-brand"
          style={{ display: "flex", alignItems: "center", gap: 8, marginRight: "auto" }}
        >
          <PaperPlaneTilt size={20} color="var(--color-accent)" weight="regular" />
          <span style={{ fontSize: 16, fontWeight: 500 }}>Travel HQ</span>
        </Link>

        <nav className="top-nav" aria-label="Primary">
          {/* No inline color/textDecoration/fontSize here: `.top-nav a` in
              styles.css owns them, and an inline `color` would outrank the
              `[aria-current='page']` accent rule, leaving the active page
              announced to screen readers but invisible to everyone else. */}
          {NAV.filter((item) => !sharedOnly || !item.householdWide).map(
            ({ href, label, comingSoon }) => (
              <Link
                key={href}
                href={href}
                className={comingSoon ? "nav-link-with-badge" : undefined}
                aria-current={location === href ? "page" : undefined}
              >
                {label}
                {comingSoon && <span className="tag tag-neutral tag-sm nav-soon-badge">Soon</span>}
              </Link>
            ),
          )}

          {!sharedOnly && (
            <Link
              href="/import"
              className="btn btn-secondary"
              aria-current={
                location === "/import" || location === "/extractions" ? "page" : undefined
              }
            >
              <TrayArrowDown size={16} />
              Import
            </Link>
          )}
        </nav>

        {!sharedOnly && (
          <Link
            href="/settings"
            className="mobile-settings-btn"
            aria-label="Settings"
            title="Settings"
            aria-current={location === "/settings" ? "page" : undefined}
          >
            <GearSix size={16} aria-hidden="true" />
          </Link>
        )}

        <button
          type="button"
          className="theme-toggle-btn"
          aria-label={themeId === "dark" ? "Switch to light mode" : "Switch to dark mode"}
          title={themeId === "dark" ? "Switch to light mode" : "Switch to dark mode"}
          onClick={toggleTheme}
        >
          {themeId === "dark" ? <Sun size={16} /> : <Moon size={16} />}
        </button>

        {identity && (
          <AccountMenu
            email={identity.email}
            displayName={identity.displayName ?? null}
            canSignOut={identity.authMode === "google"}
            sharedOnly={sharedOnly}
            api={api}
          />
        )}
      </header>

      {!online && (
        <div className="offline-banner" role="status" data-testid="offline-banner">
          <CloudSlash size={16} weight="bold" aria-hidden="true" />
          <span>
            You are offline · Showing saved trips
            {syncedAgo ? ` (synced ${syncedAgo})` : ""}
          </span>
        </div>
      )}

      <main id="main-content" tabIndex={-1} ref={mainRef} className="page">
        {children}
      </main>
      <BottomTabs sharedOnly={sharedOnly} />
    </LiveAnnouncerProvider>
  );
}

/* The avatar chip, now a disclosure button: on mobile the collapsed header
   leaves Settings and Cards with no home in the tab bar, so they live here
   (the handoff's "behind the avatar" note). Disclosure pattern, not
   role="menu" — two links don't warrant arrow-key management. */
function AccountMenu({
  email,
  displayName,
  canSignOut,
  sharedOnly,
  api,
}: {
  email: string;
  displayName: string | null;
  canSignOut: boolean;
  sharedOnly: boolean;
  api: { auth: Pick<(typeof defaultApi)["auth"], "logout"> };
}) {
  const [open, setOpen] = useState(false);
  const [, setLocation] = useLocation();
  const { households, activeHouseholdId, switchHousehold } = useHouseholds();
  const [switching, setSwitching] = useState(false);
  const switcherHeadingId = useId();
  const label = displayName ?? email;
  const active = households.find((h) => h.id === activeHouseholdId) ?? null;

  /* Lands on Today rather than staying put: the page you were on (a trip, a
     booking) belongs to the household you just left. The provider remounts
     every page on the switch, so nothing fetched for the old one survives. */
  async function choose(id: string) {
    if (id === activeHouseholdId) return;
    setSwitching(true);
    try {
      await switchHousehold(id);
      setLocation("/");
    } finally {
      setSwitching(false);
      setOpen(false);
    }
  }

  async function signOut() {
    setOfflineUserRole(null);
    setLastSyncedAt(null);
    resetPrefetchState();
    await clearOfflineCache().catch(() => undefined);
    await api.auth.logout().catch(() => undefined);
    window.location.assign("/");
  }
  const [location] = useLocation();
  const wrapRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  /* A menu link navigated — the popup's job is done. */
  useEffect(() => {
    void location;
    setOpen(false);
  }, [location]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div className="nav-user-wrap" ref={wrapRef}>
      {/* The household every page is acting for, at a glance. Same menu as
          the avatar: that is where the switcher lives. */}
      {active && (
        <button
          type="button"
          className="household-pill-btn"
          title="Switch household"
          aria-expanded={open}
          aria-controls="nav-user-menu"
          onClick={() => setOpen((o) => !o)}
        >
          <HouseLine size={14} aria-hidden="true" />
          <span className="household-pill-name">{active.name}</span>{" "}
          <span className="tag tag-neutral tag-sm household-pill-role">{active.role}</span>
          <SrOnly>, active household</SrOnly>
        </button>
      )}
      <button
        type="button"
        ref={buttonRef}
        className="nav-user"
        title={label}
        aria-label="Account menu"
        aria-expanded={open}
        aria-controls="nav-user-menu"
        onClick={() => setOpen((o) => !o)}
      >
        {label.slice(0, 1).toUpperCase()}
      </button>
      {open && (
        <div className="nav-user-menu" id="nav-user-menu" data-testid="nav-user-menu">
          <div className="nav-user-header">
            {displayName && <span className="nav-user-name">{displayName}</span>}
            <span className="nav-user-email">{email}</span>
          </div>
          {/* Only with two or more: a switcher with one option is noise. Uses
              direct-activation buttons rather than radio inputs so keyboard
              browsing never switches households or navigates away on focus. */}
          {households.length > 1 && (
            // biome-ignore lint/a11y/useSemanticElements: non-form ARIA group container
            <div
              className="nav-household-switcher"
              role="group"
              aria-labelledby={switcherHeadingId}
            >
              <span id={switcherHeadingId} className="nav-menu-section">
                Switch Household
              </span>
              {households.map((h) => {
                const isActive = h.id === activeHouseholdId;
                return (
                  <button
                    key={h.id}
                    type="button"
                    className={`nav-household-option${isActive ? " active" : ""}`}
                    aria-current={isActive ? "true" : undefined}
                    aria-disabled={switching || undefined}
                    aria-busy={switching || undefined}
                    onClick={() => {
                      if (switching) return;
                      void choose(h.id);
                    }}
                  >
                    <span className="nav-household-check" aria-hidden="true">
                      {isActive && <Check size={14} weight="bold" />}
                    </span>
                    <span className="nav-household-name">{h.name}</span>
                    {/* Hidden from the button's accessible name ("Alpha", not
                        "Alpha owner"); the role is still in the title. */}
                    <span className="tag tag-neutral tag-sm" aria-hidden="true" title={h.role}>
                      {h.role}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
          <span className="nav-menu-section" aria-hidden="true">
            Account
          </span>
          {/* Outside the sharedOnly gate on purpose. Your profile is your own
              row, and the activity log is scoped by the SERVER — an owner
              reads the household's history, everyone else reads only the
              entries they are the actor or the subject of. Both answer "what
              happened to MY data", which is a question a viewer is entitled to
              ask, so hiding them would be hiding somebody's own record from
              them. */}
          <Link href="/me" aria-current={location === "/me" ? "page" : undefined}>
            Your profile
          </Link>
          {!sharedOnly && (
            <>
              <Link href="/settings" aria-current={location === "/settings" ? "page" : undefined}>
                Settings
              </Link>
              <Link
                href="/cards"
                className={!CARDS_OPTIMIZER_ENABLED ? "nav-link-with-badge" : undefined}
                aria-current={location === "/cards" ? "page" : undefined}
              >
                Cards
                {!CARDS_OPTIMIZER_ENABLED && (
                  <span className="tag tag-neutral tag-sm nav-soon-badge">Soon</span>
                )}
              </Link>
            </>
          )}
          <Link href="/audit" aria-current={location === "/audit" ? "page" : undefined}>
            Activity
          </Link>
          {canSignOut && (
            <button type="button" className="nav-sign-out" onClick={() => void signOut()}>
              Sign out
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/* Mobile-only (styles.css hides it above 760px). Settings/Cards live in the
   AccountMenu above rather than the tab bar, per the mobile/PWA handoff. */
const TABS = [
  { href: "/", label: "Today", Icon: House },
  { href: "/trips", label: "Trips", Icon: SuitcaseRolling },
  { href: "/import", label: "Import", Icon: TrayArrowDown },
  { href: "/checklist", label: "Checklist", Icon: CheckSquare },
  /* Was People. "You" replaces it rather than joining it because the roster
     moved into Settings, and because this fixes a live problem: notification
     setup now lives on /me, and until now it was unreachable from the tab bar
     — which is exactly where someone enables notifications, on the phone they
     want them on. */
  { href: "/me", label: "You", Icon: UserCircle },
];

export function BottomTabs({ sharedOnly = false }: { sharedOnly?: boolean }) {
  const [location] = useLocation();
  return (
    <nav className="bottom-tabs" aria-label="Tabs">
      {/* Only /import is withheld from a viewer here. /me is theirs. */}
      {TABS.filter(({ href }) => !sharedOnly || href !== "/import").map(({ href, label, Icon }) => {
        /* startsWith, unlike the top nav's exact match, so /trips/:id keeps
           the Trips tab lit. */
        const active =
          href === "/"
            ? location === "/"
            : href === "/import"
              ? location.startsWith("/import") || location.startsWith("/extractions")
              : location.startsWith(href);
        return (
          <Link key={href} href={href} aria-current={active ? "page" : undefined}>
            <Icon size={20} weight={active ? "fill" : "regular"} />
            <span>{label}</span>
          </Link>
        );
      })}
    </nav>
  );
}
