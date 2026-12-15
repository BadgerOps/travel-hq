import {
  Suspense,
  createContext,
  lazy,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ArrowsClockwise, CheckCircle, X } from "@phosphor-icons/react";
import { api as defaultApi } from "./client.js";
import { useIdentity } from "./identity.js";
import { ChunkErrorBoundary } from "../components/ChunkErrorBoundary.js";
import type { BillingSummary, ProFeature } from "../../shared/billing.js";

const defaultLoadUpgradeModal = () =>
  import("../components/UpgradeModal.js").then((m) => ({ default: m.UpgradeModal }));

export type CheckoutReturnStatus = "idle" | "polling" | "activated" | "timeout" | "canceled";

export type BillingContextValue = {
  api: typeof defaultApi;
  summary: BillingSummary | null;
  refresh: () => Promise<BillingSummary | null>;
  openUpgradeModal: (feature?: ProFeature | null) => void;
  closeUpgradeModal: () => void;
  modalOpen: boolean;
  modalFeature: ProFeature | null;
  checkoutStatus: CheckoutReturnStatus;
  dismissCheckoutStatus: () => void;
  /** True when the visitor arrived with `?upgrade=1`, preserved after the query param is stripped. */
  upgradeRequested: boolean;
};

const BillingContext = createContext<BillingContextValue | null>(null);

const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_POLL_TIMEOUT_MS = 15_000;

function readSearchParam(key: string): string | null {
  try {
    return new URLSearchParams(window.location.search).get(key);
  } catch {
    return null;
  }
}

function stripSearchParam(key: string): void {
  try {
    const url = new URL(window.location.href);
    if (!url.searchParams.has(key)) return;
    url.searchParams.delete(key);
    const next = `${url.pathname}${url.search}${url.hash}`;
    window.history.replaceState(window.history.state, "", next);
  } catch {
    // Ignore in non-browser harnesses.
  }
}

/**
 * Returns the shared BillingContext if mounted inside BillingProvider,
 * or null when a component is rendered standalone (e.g. isolated unit tests).
 */
export function useOptionalBillingContext(): BillingContextValue | null {
  return useContext(BillingContext);
}

/**
 * Returns a callback that opens the in-context Family Pro upgrade modal.
 * Safe to call even outside BillingProvider (no-op fallback in isolated tests).
 */
export function useOpenUpgradeModal(): (feature?: ProFeature | null) => void {
  const ctx = useContext(BillingContext);
  return useCallback(
    (feature?: ProFeature | null) => {
      ctx?.openUpgradeModal(feature ?? null);
    },
    [ctx],
  );
}

export function BillingProvider({
  api = defaultApi,
  navigate,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  pollTimeoutMs = DEFAULT_POLL_TIMEOUT_MS,
  loadUpgradeModal = defaultLoadUpgradeModal,
  children,
}: {
  api?: typeof defaultApi;
  /** Test seam for Stripe Checkout redirects inside UpgradeModal. */
  navigate?: (url: string) => void;
  /** Test seam for post-checkout polling interval (default 2s). */
  pollIntervalMs?: number;
  /** Test seam for post-checkout polling timeout (default 15s). */
  pollTimeoutMs?: number;
  /** Test seam for overriding the lazy UpgradeModal chunk loader. */
  loadUpgradeModal?: typeof defaultLoadUpgradeModal;
  children: ReactNode;
}) {
  const identity = useIdentity();
  const [summary, setSummary] = useState<BillingSummary | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [modalFeature, setModalFeature] = useState<ProFeature | null>(null);
  const [modalAttempt, setModalAttempt] = useState(0);
  const modalLoadFailedRef = useRef(false);
  const loadTrackedUpgradeModal = useCallback(
    () =>
      loadUpgradeModal().then(
        (mod) => {
          modalLoadFailedRef.current = false;
          return mod;
        },
        (err) => {
          modalLoadFailedRef.current = true;
          throw err;
        },
      ),
    [loadUpgradeModal],
  );
  const [UpgradeModalComponent, setUpgradeModalComponent] = useState(() =>
    lazy(loadTrackedUpgradeModal),
  );
  const [checkoutStatus, setCheckoutStatus] = useState<CheckoutReturnStatus>(() => {
    const param = readSearchParam("billing");
    if (param === "success") return "polling";
    if (param === "canceled") return "canceled";
    return "idle";
  });
  const [refreshing, setRefreshing] = useState(false);
  const [upgradeRequested, setUpgradeRequested] = useState<boolean>(
    () => readSearchParam("upgrade") === "1",
  );
  const autoOpenedUpgradeRef = useRef(false);

  const fetchSummary = useCallback(async (): Promise<BillingSummary | null> => {
    const getBilling = api?.billing?.get;
    if (typeof getBilling !== "function") return null;
    try {
      const data = await getBilling();
      setSummary(data);
      return data;
    } catch {
      return null;
    }
  }, [api]);

  const refresh = useCallback(async (): Promise<BillingSummary | null> => {
    setRefreshing(true);
    try {
      const data = await fetchSummary();
      if (data?.plan === "pro") {
        setCheckoutStatus((prev) =>
          prev === "polling" || prev === "timeout" ? "activated" : prev,
        );
        stripSearchParam("billing");
      }
      return data;
    } finally {
      setRefreshing(false);
    }
  }, [fetchSummary]);

  // Initial load + automatic polling when returning from Stripe Checkout with ?billing=success.
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const billingParam = readSearchParam("billing");

    if (billingParam === "canceled") {
      stripSearchParam("billing");
    }

    const startedAt = Date.now();

    const runCheck = async () => {
      const data = await fetchSummary();
      if (cancelled) return;

      if (billingParam !== "success") return;

      if (data?.plan === "pro") {
        setCheckoutStatus("activated");
        stripSearchParam("billing");
        return;
      }

      const elapsed = Date.now() - startedAt;
      if (elapsed >= pollTimeoutMs) {
        setCheckoutStatus("timeout");
        stripSearchParam("billing");
        return;
      }

      const remaining = Math.max(0, pollTimeoutMs - elapsed);
      const nextDelay = Math.min(pollIntervalMs, remaining);
      timer = setTimeout(() => {
        void runCheck();
      }, nextDelay);
    };

    void runCheck();

    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [fetchSummary, pollIntervalMs, pollTimeoutMs]);

  // Auto-open the upgrade modal once when arriving via /settings?upgrade=1#billing
  // as a signed-in household owner on Free Starter.
  useEffect(() => {
    if (autoOpenedUpgradeRef.current) return;
    if (readSearchParam("upgrade") !== "1") return;
    if (!summary || !identity) return;

    autoOpenedUpgradeRef.current = true;
    setUpgradeRequested(true);
    stripSearchParam("upgrade");

    if (summary.billingEnforced && summary.plan !== "pro" && identity.role === "owner") {
      setModalFeature(null);
      setModalOpen(true);
    }
  }, [summary, identity]);

  // Prefetch the UpgradeModal chunk while idle for free-plan households when
  // billing is enforced so sw.js caches it for offline use without adding it
  // to the initial boot bundle.
  useEffect(() => {
    if (!summary?.billingEnforced || summary.plan === "pro") return;
    const prefetch = () => {
      void loadUpgradeModal().catch(() => {});
    };
    if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
      const id = window.requestIdleCallback(prefetch);
      return () => {
        if (typeof window.cancelIdleCallback === "function") {
          window.cancelIdleCallback(id);
        }
      };
    }
    const timer = setTimeout(prefetch, 2_000);
    return () => clearTimeout(timer);
  }, [summary?.billingEnforced, summary?.plan, loadUpgradeModal]);

  const retryUpgradeModal = useCallback(() => {
    setUpgradeModalComponent(() => lazy(loadTrackedUpgradeModal));
    setModalAttempt((n) => n + 1);
  }, [loadTrackedUpgradeModal]);

  const openUpgradeModal = useCallback(
    (feature: ProFeature | null = null) => {
      setModalFeature(feature);
      setModalOpen(true);
      if (modalLoadFailedRef.current) {
        setUpgradeModalComponent(() => lazy(loadTrackedUpgradeModal));
        setModalAttempt((n) => n + 1);
      }
    },
    [loadTrackedUpgradeModal],
  );

  const closeUpgradeModal = useCallback(() => {
    setModalOpen(false);
  }, []);

  const dismissCheckoutStatus = useCallback(() => {
    setCheckoutStatus("idle");
  }, []);

  const value = useMemo<BillingContextValue>(
    () => ({
      api,
      summary,
      refresh,
      openUpgradeModal,
      closeUpgradeModal,
      modalOpen,
      modalFeature,
      checkoutStatus,
      dismissCheckoutStatus,
      upgradeRequested,
    }),
    [
      api,
      summary,
      refresh,
      openUpgradeModal,
      closeUpgradeModal,
      modalOpen,
      modalFeature,
      checkoutStatus,
      dismissCheckoutStatus,
      upgradeRequested,
    ],
  );

  return (
    <BillingContext.Provider value={value}>
      {checkoutStatus !== "idle" && (
        <div
          className={`billing-return-banner billing-return-banner--${checkoutStatus}`}
          role="status"
          data-testid="billing-return-banner"
        >
          <div className="billing-return-banner-inner">
            <div className="billing-return-banner-copy">
              {checkoutStatus === "activated" && (
                <>
                  <CheckCircle size={16} aria-hidden="true" />
                  <span>You&apos;re on Family Pro! Everything is unlocked for your household.</span>
                </>
              )}
              {checkoutStatus === "polling" && (
                <span>Activating Family Pro… confirming your subscription with Stripe.</span>
              )}
              {checkoutStatus === "timeout" && (
                <span>
                  Your Family Pro subscription is still activating. Refresh status in a moment if it
                  hasn&apos;t unlocked yet.
                </span>
              )}
              {checkoutStatus === "canceled" && (
                <span>Checkout was canceled — no charges were made.</span>
              )}
            </div>
            <div className="billing-return-banner-actions">
              {checkoutStatus === "timeout" && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={refreshing}
                  onClick={() => void refresh()}
                >
                  <ArrowsClockwise size={14} aria-hidden="true" />
                  {refreshing ? "Refreshing…" : "Refresh status"}
                </button>
              )}
              {checkoutStatus !== "polling" && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  aria-label="Dismiss billing notice"
                  onClick={dismissCheckoutStatus}
                >
                  <X size={14} />
                </button>
              )}
            </div>
          </div>
        </div>
      )}
      {children}
      {modalOpen && (
        <ChunkErrorBoundary
          resetKey={`${modalFeature ?? "upgrade"}-${modalAttempt}`}
          reloadLabel="Try again"
          onReload={retryUpgradeModal}
          onDismiss={closeUpgradeModal}
          modal
        >
          <Suspense
            fallback={
              <p className="text-muted" role="status">
                Loading…
              </p>
            }
          >
            <UpgradeModalComponent
              feature={modalFeature}
              summary={summary}
              api={api}
              navigate={navigate}
              onClose={closeUpgradeModal}
            />
          </Suspense>
        </ChunkErrorBoundary>
      )}
    </BillingContext.Provider>
  );
}
