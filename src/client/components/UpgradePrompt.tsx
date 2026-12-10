import { useEffect, useState } from "react";
import { Sparkle } from "@phosphor-icons/react";
import { api as defaultApi } from "../api/client.js";
import { useIdentity } from "../api/identity.js";
import { useOptionalBillingContext, useOpenUpgradeModal } from "../api/billing.js";
import {
  FAMILY_PRO_PRICE_LABEL,
  type BillingSummary,
  type ProFeature,
} from "../../shared/billing.js";

/**
 * Loads the household's billing summary quietly. Reads from the shared
 * `BillingProvider` cache whenever mounted inside one with the same API client,
 * and falls back to a local fetch for isolated unit tests. Returns `null` when
 * the API client stub omits `billing.get`, when the fetch fails, or before it
 * resolves — so features never flicker behind a paywall on non-enforced or
 * self-hosted instances.
 */
export function useBilling(api: typeof defaultApi = defaultApi): BillingSummary | null {
  const ctx = useOptionalBillingContext();
  const useShared = ctx !== null && api === ctx.api;
  const [localSummary, setLocalSummary] = useState<BillingSummary | null>(null);

  useEffect(() => {
    if (useShared) return;
    const getBilling = api?.billing?.get;
    if (typeof getBilling !== "function") return;
    let cancelled = false;
    void getBilling()
      .then((data) => {
        if (!cancelled) setLocalSummary(data);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [api, useShared]);

  return useShared ? ctx.summary : localSummary;
}

/**
 * True ONLY when billing enforcement is active on this deployment AND the
 * household does not hold the given Family Pro entitlement.
 */
export function isFeatureLocked(
  billing: BillingSummary | null,
  feature: ProFeature,
): boolean {
  return Boolean(billing?.billingEnforced && !billing.entitlements[feature]);
}

export function UpgradePrompt({
  title,
  description,
  feature,
  compact = false,
  className = "",
}: {
  title: string;
  description: string;
  feature?: ProFeature;
  compact?: boolean;
  className?: string;
}) {
  const identity = useIdentity();
  const billingCtx = useOptionalBillingContext();
  const openUpgradeModal = useOpenUpgradeModal();
  const isOwner = identity?.role === "owner";
  const isViewer = identity?.role === "viewer";

  if (billingCtx?.summary && !billingCtx.summary.billingEnforced) {
    return null;
  }

  return (
    <aside
      className={`upgrade-prompt${compact ? " upgrade-prompt--compact" : ""}${className ? ` ${className}` : ""}`}
      aria-label={title}
      data-testid="upgrade-prompt"
    >
      <div className="upgrade-prompt-body">
        <div className="upgrade-prompt-head">
          <span className="tag tag-accent tag-sm">
            <Sparkle size={11} aria-hidden="true" /> Family Pro
          </span>
          <strong className="upgrade-prompt-title">{title}</strong>
        </div>
        <p className="text-muted upgrade-prompt-desc">{description}</p>
      </div>
      <div className="upgrade-prompt-cta">
        {isOwner ? (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => openUpgradeModal(feature ?? null)}
          >
            Upgrade · {FAMILY_PRO_PRICE_LABEL}
          </button>
        ) : !isViewer ? (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => openUpgradeModal(feature ?? null)}
          >
            View Family Pro
          </button>
        ) : (
          <span className="text-muted upgrade-prompt-owner-note">
            Ask a household owner to upgrade
          </span>
        )}
      </div>
    </aside>
  );
}
