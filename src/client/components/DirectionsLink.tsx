import { NavigationArrow } from "@phosphor-icons/react";
import { buildDirectionsUrl, useMapProvider, type MapTarget } from "../lib/maps.js";
import { SrOnly } from "./SrOnly.js";

/**
 * Compact one-tap external directions link for any resolved booking location.
 * Targets Google Maps by default or Apple Maps when the user switches their
 * map provider preference.
 */
export function DirectionsLink({
  target,
  label = "Directions",
  contextLabel,
  className,
  stopPropagation = false,
  compact = false,
}: {
  target: MapTarget | null;
  label?: string;
  contextLabel?: string;
  className?: string;
  stopPropagation?: boolean;
  compact?: boolean;
}) {
  const [provider] = useMapProvider();
  if (!target) return null;
  const href = buildDirectionsUrl(target, provider);
  if (!href) return null;

  const providerName = provider === "apple" ? "Apple Maps" : "Google Maps";
  const destination = contextLabel ?? target.label ?? target.address;

  const classes = ["directions-link", compact && "directions-link--compact", className]
    .filter(Boolean)
    .join(" ");

  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={classes}
      title={`Open in ${providerName}`}
      onClick={stopPropagation ? (event) => event.stopPropagation() : undefined}
    >
      <NavigationArrow size={compact ? 12 : 13} aria-hidden="true" />
      <span>{label}</span>
      <SrOnly>
        {destination ? ` to ${destination} in ${providerName}` : ` in ${providerName}`}
      </SrOnly>
    </a>
  );
}
