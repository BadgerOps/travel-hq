import { useEffect, useState } from "react";
import { Link } from "wouter";
import { Sparkle } from "@phosphor-icons/react";
import { api as defaultApi } from "../api/client.js";
import { useIdentity } from "../api/identity.js";
import {
  FAMILY_PRO_PRICE_LABEL,
  type BillingSummary,
  type ProFeature,
} from "../../shared/billing.js";

/**
 * Loads the household's billing summary quietly. Returns `null` when the API
 * client stub omits `billing.get` (unit tests), when the fetch fails, or before
 * it resolves — so features never flicker behind a paywall on non-enforced or
 * self-hosted instances.
 */
export function useBilling(api: typeof defaultApi = defaultApi): BillingSummary | null {
  const [summary, setSummary] = useState<BillingSummary | null>(null);

  useEffect(() => {
    const getBilling = api?.billing?.get;
    if (typeof getBilling !== "function") return;
    let cancelled = false;
    void getBilling()
      .then((data) => {
        if (!cancelled) setSummary(data);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [api]);

  return summary;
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
  compact = false,
  className = "",
}: {
  title: string;
  description: string;
  compact?: boolean;
  className?: string;
}) {
  const identity = useIdentity();
  const isOwner = identity?.role === "owner";
  const isViewer = identity?.role === "viewer";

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
          <Link href="/settings#billing" className="btn btn-primary btn-sm">
            Upgrade · {FAMILY_PRO_PRICE_LABEL}
          </Link>
        ) : !isViewer ? (
          <Link href="/settings#billing" className="btn btn-secondary btn-sm">
            View plan in Settings
          </Link>
        ) : (
          <span className="text-muted upgrade-prompt-owner-note">
            Ask a household owner to upgrade
          </span>
        )}
      </div>
    </aside>
  );
}
