import { useEffect, useId, useRef, useState } from "react";
import { Sparkle, X } from "@phosphor-icons/react";
import { api as defaultApi } from "../api/client.js";
import { useIdentity } from "../api/identity.js";
import { errorMessage } from "../lib/errors.js";
import {
  FAMILY_PRO_PRICE_LABEL,
  type BillingSummary,
  type ProFeature,
} from "../../shared/billing.js";

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

const MODAL_BENEFITS = [
  "Unlimited active family trips",
  "Personal @thetravelhq.app email forwarding & AI / PDF booking imports",
  "Free-Cancellation Radar & automated Trip Check warnings",
  "Morning push digests, pre-event reminders & private calendar (.ics) feeds",
  "Host multi-household trips & Decision Board voting",
] as const;

function featureCopy(
  feature: ProFeature | null,
  summary: BillingSummary | null,
): { title: string; subtitle: string } {
  const limit = summary?.activeTripLimit ?? 1;
  switch (feature) {
    case "unlimited_trips":
      return {
        title: "Unlock unlimited active family trips",
        subtitle: `You've reached your ${limit} active trip limit on Free Starter. One subscription covers your whole household.`,
      };
    case "email_import":
      return {
        title: "Unlock automatic email & PDF imports",
        subtitle:
          "Forward confirmations to your household @thetravelhq.app address or upload PDFs. One subscription covers your whole household.",
      };
    case "calendar_feeds":
      return {
        title: "Unlock private calendar (.ics) feeds",
        subtitle:
          "Keep Apple and Google Calendar synced automatically. One subscription covers your whole household.",
      };
    case "push_notifications":
      return {
        title: "Unlock daily digests & flight reminders",
        subtitle:
          "Get morning trip briefings and pre-event push alerts on your devices. One subscription covers your whole household.",
      };
    case "trip_collaboration_host":
      return {
        title: "Host multi-household family trips",
        subtitle:
          "Invite another household onto trips you host — invited guests always join free. One subscription covers your whole household.",
      };
    case "decision_board":
      return {
        title: "Unlock Pre-Booking Decision Boards",
        subtitle:
          "Compare flight, hotel, and activity options side by side and vote together. One subscription covers your whole household.",
      };
    case "cancellation_radar":
      return {
        title: "Unlock Free-Cancellation Radar",
        subtitle:
          "Track every refundable hotel and car deadline with 14-day countdowns and 48h reminders. One subscription covers your whole household.",
      };
    case "trip_linter":
      return {
        title: "Unlock automated Trip Check warnings",
        subtitle:
          "Spot uncovered hotel nights, double-booked travelers, and tight airport connections automatically. One subscription covers your whole household.",
      };
    default:
      return {
        title: "Upgrade to Family Pro",
        subtitle:
          "Everything your household needs to travel calmly all year. One subscription covers your whole household.",
      };
  }
}

function currentReturnTo(): string {
  try {
    const params = new URLSearchParams(window.location.search);
    params.delete("billing");
    params.delete("upgrade");
    const search = params.toString();
    const pathname = window.location.pathname.startsWith("/") ? window.location.pathname : "/";
    return `${pathname}${search ? `?${search}` : ""}${window.location.hash}`;
  } catch {
    return "/settings#billing";
  }
}

function returnDestinationLabel(): string {
  try {
    const path = window.location.pathname;
    if (path === "/trips") return "Trips";
    if (path.startsWith("/trips/")) return "your trip";
    if (path === "/import" || path === "/extractions") return "Import";
    if (path === "/settings") return "Settings";
    if (path === "/checklist") return "Checklist";
    if (path === "/me") return "your profile";
    if (path === "/") return "Today";
  } catch {
    // Non-browser fallback
  }
  return "this page";
}

export function UpgradeModal({
  feature,
  summary,
  api = defaultApi,
  navigate = (url: string) => {
    window.location.assign(url);
  },
  onClose,
}: {
  feature: ProFeature | null;
  summary: BillingSummary | null;
  api?: typeof defaultApi;
  navigate?: (url: string) => void;
  onClose: () => void;
}) {
  const identity = useIdentity();
  const isOwner = identity?.role === "owner";
  const titleId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { title, subtitle } = featureCopy(feature, summary);
  const checkoutConfigured = summary?.checkoutConfigured !== false;
  const returnLabel = returnDestinationLabel();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
        return;
      }
      if (e.key !== "Tab" || !panel.current) return;
      const items = panel.current.querySelectorAll<HTMLElement>(FOCUSABLE);
      if (items.length === 0) return;
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const active = document.activeElement;
      if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, []);

  useEffect(() => {
    const previouslyFocused = document.activeElement as HTMLElement | null;
    panel.current?.focus();
    return () => {
      previouslyFocused?.focus?.();
    };
  }, []);

  async function startCheckout() {
    setBusy(true);
    setError(null);
    try {
      const { url } = await api.billing.checkout({ returnTo: currentReturnTo() });
      navigate(url);
    } catch (err: unknown) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Escape key closes the dialog via window listener
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape key closes the dialog via window listener
    <div
      className="dialog-backdrop upgrade-modal-backdrop"
      data-testid="upgrade-modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panel}
        className="upgrade-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-testid="upgrade-modal"
      >
        <div className="upgrade-modal-top">
          <span className="tag tag-accent upgrade-modal-badge">
            <Sparkle size={13} weight="fill" aria-hidden="true" /> Family Pro
          </span>
          <button
            type="button"
            className="btn btn-ghost upgrade-modal-close"
            aria-label="Close modal"
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </div>

        <h2 id={titleId} className="upgrade-modal-title">
          {title}
        </h2>
        <p className="upgrade-modal-subtitle">{subtitle}</p>

        <div className="upgrade-modal-pricing">
          <div className="upgrade-modal-price">
            <strong>$39</strong>
            <span>/ year</span>
          </div>
          <span className="upgrade-modal-price-meta">Per household · cancel anytime</span>
        </div>

        <ul className="upgrade-modal-benefits">
          {MODAL_BENEFITS.map((benefit) => (
            <li key={benefit}>
              <Sparkle size={15} weight="fill" aria-hidden="true" />
              <span>{benefit}</span>
            </li>
          ))}
        </ul>

        {error && (
          <p className="warning upgrade-modal-error" role="alert">
            {error}
          </p>
        )}

        <div className="upgrade-modal-actions">
          {isOwner ? (
            checkoutConfigured ? (
              <>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={onClose}
                  disabled={busy}
                >
                  Not now
                </button>
                <button
                  type="button"
                  className="btn btn-primary upgrade-modal-checkout"
                  onClick={() => void startCheckout()}
                  disabled={busy}
                >
                  {busy
                    ? "Redirecting to checkout…"
                    : `Continue to checkout — ${FAMILY_PRO_PRICE_LABEL}`}
                </button>
              </>
            ) : (
              <>
                <p className="text-muted upgrade-modal-owner-note">
                  Online checkout is not configured yet on this server.
                </p>
                <button type="button" className="btn btn-secondary" onClick={onClose}>
                  Close
                </button>
              </>
            )
          ) : (
            <>
              <p className="upgrade-modal-owner-note">
                Ask a household owner to upgrade your household to Family Pro.
              </p>
              <button type="button" className="btn btn-secondary" onClick={onClose}>
                Close
              </button>
            </>
          )}
        </div>

        {isOwner && checkoutConfigured && (
          <p className="upgrade-modal-return-note">
            You will return right back to {returnLabel} after checkout.
          </p>
        )}
      </div>
    </div>
  );
}
