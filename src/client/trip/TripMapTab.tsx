import { useEffect, useMemo, useRef, useState } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import {
  AirplaneTakeoff,
  ArrowClockwise,
  MapPin,
  NavigationArrow,
  WifiSlash,
  X,
} from "@phosphor-icons/react";
import type { api as defaultApi } from "../api/client.js";
import type { Booking, ItineraryDay, Person, Trip } from "../api/types.js";
import { useCanWrite, useGeocodingEnabled } from "../api/identity.js";
import { useIsOffline } from "../lib/connectivity.js";
import { formatTimeInZone } from "../lib/dates.js";
import { errorMessage, isOfflineError } from "../lib/errors.js";
import {
  bookingMapTarget,
  buildDirectionsUrl,
  buildMultiStopRouteUrl,
  useMapProvider,
  type MapTarget,
} from "../lib/maps.js";
import { DirectionsLink } from "../components/DirectionsLink.js";
import { SrOnly } from "../components/SrOnly.js";
import {
  hasValidCoordinates,
  isValidLatitude,
  isValidLongitude,
  resolveBookingAddress,
  resolveGeocodableQuery,
} from "../../shared/location.js";
import "./map.css";

type MapStop = {
  booking: Booking;
  address: string | null;
  target: MapTarget | null;
  mapped: boolean;
  dayDate: string | null;
};

export function TripMapTab({
  trip,
  bookings,
  people,
  api,
  onBookingClick,
  onBookingUpdated,
  reloadKey = 0,
}: {
  trip: Trip;
  bookings: Booking[];
  people: Person[];
  api: typeof defaultApi;
  onBookingClick?: (booking: Booking) => void;
  onBookingUpdated?: () => void;
  reloadKey?: number;
}) {
  const canWrite = useCanWrite();
  const geocodingEnabled = useGeocodingEnabled();
  const offline = useIsOffline();
  const [provider, setProvider] = useMapProvider();

  const [days, setDays] = useState<ItineraryDay[] | null>(null);
  const [selectedDay, setSelectedDay] = useState<string>("all");
  const [personId, setPersonId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedStopId, setSelectedStopId] = useState<string | null>(null);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [editingCoordId, setEditingCoordId] = useState<string | null>(null);
  const [latInput, setLatInput] = useState("");
  const [lngInput, setLngInput] = useState("");
  const [coordBusy, setCoordBusy] = useState(false);
  const [coordFeedback, setCoordFeedback] = useState<Record<string, string>>({});

  // Fetch server-grouped itinerary so day and traveler filters match DayView exactly.
  useEffect(() => {
    void reloadKey;
    let cancelled = false;
    setLoadError(null);
    api.trips
      .itinerary(trip.id, personId ?? undefined)
      .then((result) => {
        if (cancelled) return;
        setDays(result);
        setSelectedDay((current) => {
          if (current === "all") return "all";
          return result.some((d) => d.date === current) ? current : "all";
        });
      })
      .catch((err) => {
        if (!cancelled) {
          setLoadError(
            isOfflineError(err) ? errorMessage(err) : "Couldn't load this trip's map itinerary.",
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [api, trip.id, personId, reloadKey]);

  const activeStops = useMemo<MapStop[]>(() => {
    const seen = new Set<string>();
    const list: MapStop[] = [];

    const pushBooking = (b: Booking, dayDate: string | null) => {
      if (b.status === "cancelled" || seen.has(b.id)) return;
      seen.add(b.id);
      const address = resolveBookingAddress(b);
      const target = bookingMapTarget(b);
      const mapped = hasValidCoordinates(b);
      list.push({ booking: b, address, target, mapped, dayDate });
    };

    if (days) {
      if (selectedDay === "all") {
        for (const day of days) {
          for (const b of day.bookings) pushBooking(b, day.date);
        }
        // Include undated bookings from the trip list when viewing All days.
        for (const b of bookings) {
          if (personId && !b.personIds.includes(personId)) continue;
          pushBooking(b, null);
        }
      } else {
        const day = days.find((d) => d.date === selectedDay);
        if (day) {
          for (const b of day.bookings) pushBooking(b, day.date);
        }
      }
    } else {
      for (const b of bookings) {
        if (personId && !b.personIds.includes(personId)) continue;
        pushBooking(b, null);
      }
    }

    return list;
  }, [days, selectedDay, bookings, personId]);

  const mappedStops = useMemo(() => activeStops.filter((s) => s.mapped), [activeStops]);
  const unmappedStops = useMemo(() => activeStops.filter((s) => !s.mapped), [activeStops]);

  const selectedStop = useMemo(
    () => mappedStops.find((s) => s.booking.id === selectedStopId) ?? null,
    [mappedStops, selectedStopId],
  );

  // Clear selection if the selected stop is no longer in the filtered set.
  useEffect(() => {
    if (selectedStopId && !mappedStops.some((s) => s.booking.id === selectedStopId)) {
      setSelectedStopId(null);
    }
  }, [mappedStops, selectedStopId]);

  const dayRouteUrl = useMemo(
    () =>
      buildMultiStopRouteUrl(
        activeStops
          .filter((s) => s.mapped || Boolean(resolveGeocodableQuery(s.booking)))
          .map((s) => s.target)
          .filter((t): t is MapTarget => t !== null),
      ),
    [activeStops],
  );

  const configuredTileUrl =
    (import.meta.env?.VITE_MAP_TILE_URL as string | undefined)?.trim() || null;
  const configuredTileAttribution =
    (import.meta.env?.VITE_MAP_TILE_ATTRIBUTION as string | undefined)?.trim() || "";

  // Leaflet map instance management — only initialized when online and a tile URL is configured.
  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const layerGroupRef = useRef<L.LayerGroup | null>(null);

  useEffect(() => {
    if (offline || !configuredTileUrl || !mapContainerRef.current) {
      if (mapRef.current) {
        mapRef.current.remove();
        mapRef.current = null;
        layerGroupRef.current = null;
      }
      return;
    }

    if (!mapRef.current) {
      try {
        const map = L.map(mapContainerRef.current, {
          zoomControl: false,
          attributionControl: Boolean(configuredTileAttribution),
        }).setView([35.0116, 135.7681], 12);

        L.tileLayer(configuredTileUrl, {
          attribution: configuredTileAttribution,
          maxZoom: 19,
        }).addTo(map);

        const group = L.layerGroup().addTo(map);
        mapRef.current = map;
        layerGroupRef.current = group;
      } catch {
        // Non-visual test environments may lack full layout metrics.
        return;
      }
    }

    return () => {
      if (mapRef.current) {
        mapRef.current.remove();
        mapRef.current = null;
        layerGroupRef.current = null;
      }
    };
  }, [offline]);

  // Sync markers and dashed route line with filtered mapped stops and selection.
  useEffect(() => {
    const map = mapRef.current;
    const group = layerGroupRef.current;
    if (!map || !group || offline || !configuredTileUrl) return;

    group.clearLayers();

    if (mappedStops.length === 0) return;

    const latLngs: L.LatLngExpression[] = [];
    mappedStops.forEach((stop, index) => {
      const lat = stop.booking.latitude!;
      const lng = stop.booking.longitude!;
      latLngs.push([lat, lng]);

      const provisional = stop.booking.status !== "booked";
      const isSelected = stop.booking.id === selectedStopId;
      const pinClasses = [
        "trip-map-pin",
        provisional ? "trip-map-pin--planned" : "trip-map-pin--confirmed",
        isSelected && "trip-map-pin--selected",
      ]
        .filter(Boolean)
        .join(" ");

      const icon = L.divIcon({
        className: "trip-map-pin-icon",
        html: `<div class="${pinClasses}">${index + 1}</div>`,
        iconSize: [28, 28],
        iconAnchor: [14, 14],
      });

      const marker = L.marker([lat, lng], {
        icon,
        title: stop.booking.title,
        alt: `Stop ${index + 1}: ${stop.booking.title}`,
        zIndexOffset: isSelected ? 500 : 100,
      });
      marker.on("click", () => {
        setSelectedStopId(stop.booking.id);
      });
      marker.addTo(group);
    });

    if (latLngs.length >= 2) {
      L.polyline(latLngs, {
        color: "#bec2ff",
        weight: 2.5,
        opacity: 0.6,
        dashArray: "6 6",
      }).addTo(group);
    }

    if (selectedStop) {
      map.panTo([selectedStop.booking.latitude!, selectedStop.booking.longitude!], {
        animate: false,
      });
    } else if (latLngs.length === 1) {
      map.setView(latLngs[0]!, 14, { animate: false });
    } else {
      map.fitBounds(L.latLngBounds(latLngs), { padding: [48, 48], maxZoom: 15, animate: false });
    }
  }, [mappedStops, selectedStop, selectedStopId, offline]);

  async function retryGeocode(booking: Booking) {
    setRetryingId(booking.id);
    setCoordFeedback((prev) => ({ ...prev, [booking.id]: "" }));
    try {
      const updated = await api.bookings.geocode(booking.id);
      if (hasValidCoordinates(updated)) {
        onBookingUpdated?.();
      } else {
        setCoordFeedback((prev) => ({
          ...prev,
          [booking.id]:
            "Couldn't locate this address automatically. You can set coordinates manually.",
        }));
      }
    } catch (err) {
      setCoordFeedback((prev) => ({ ...prev, [booking.id]: errorMessage(err) }));
    } finally {
      setRetryingId(null);
    }
  }

  async function saveManualCoordinates(bookingId: string) {
    const lat = Number.parseFloat(latInput);
    const lng = Number.parseFloat(lngInput);
    if (!isValidLatitude(lat) || !isValidLongitude(lng)) {
      setCoordFeedback((prev) => ({
        ...prev,
        [bookingId]: "Enter a valid latitude (-90 to 90) and longitude (-180 to 180).",
      }));
      return;
    }
    setCoordBusy(true);
    setCoordFeedback((prev) => ({ ...prev, [bookingId]: "" }));
    try {
      await api.bookings.update(bookingId, { latitude: lat, longitude: lng });
      setEditingCoordId(null);
      setLatInput("");
      setLngInput("");
      onBookingUpdated?.();
    } catch (err) {
      setCoordFeedback((prev) => ({ ...prev, [bookingId]: errorMessage(err) }));
    } finally {
      setCoordBusy(false);
    }
  }

  const headingLabel = selectedDay === "all" ? "All days" : formatLongDayLabel(selectedDay);

  return (
    <div className="trip-map">
      {loadError && (
        <p className="warning" role="alert" style={{ margin: 0 }}>
          {loadError}
        </p>
      )}

      {/* Filter Toolbar */}
      <div className="trip-map-toolbar">
        <div className="trip-map-filters">
          <fieldset className="trip-map-pill-group" aria-label="Day filter">
            <button
              type="button"
              className={`trip-map-pill${selectedDay === "all" ? " is-active" : ""}`}
              aria-pressed={selectedDay === "all"}
              onClick={() => setSelectedDay("all")}
            >
              All days
            </button>
            {(days ?? []).map((day) => {
              const active = selectedDay === day.date;
              return (
                <button
                  key={day.date}
                  type="button"
                  className={`trip-map-pill${active ? " is-active" : ""}`}
                  aria-pressed={active}
                  onClick={() => setSelectedDay(day.date)}
                >
                  {formatShortDayPill(day.date)}
                </button>
              );
            })}
          </fieldset>

          {people.length > 0 && (
            <>
              <div className="trip-map-divider" aria-hidden="true" />
              <fieldset className="trip-map-pill-group" aria-label="Traveler filter">
                <button
                  type="button"
                  className={`trip-map-pill${personId === null ? " is-active" : ""}`}
                  aria-pressed={personId === null}
                  onClick={() => setPersonId(null)}
                >
                  Everyone
                </button>
                {people.map((p) => {
                  const active = personId === p.id;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      className={`trip-map-pill${active ? " is-active" : ""}`}
                      aria-pressed={active}
                      onClick={() => setPersonId(active ? null : p.id)}
                    >
                      {p.displayName}
                    </button>
                  );
                })}
              </fieldset>
            </>
          )}
        </div>

        <div className="trip-map-actions">
          <fieldset className="trip-map-provider" aria-label="Preferred maps app">
            <button
              type="button"
              className={provider === "google" ? "is-active" : undefined}
              aria-pressed={provider === "google"}
              onClick={() => setProvider("google")}
            >
              Google Maps
            </button>
            <button
              type="button"
              className={provider === "apple" ? "is-active" : undefined}
              aria-pressed={provider === "apple"}
              onClick={() => setProvider("apple")}
            >
              Apple Maps
            </button>
          </fieldset>

          {dayRouteUrl && (
            <a
              href={dayRouteUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn-secondary trip-map-route-btn"
            >
              <NavigationArrow size={14} aria-hidden="true" />
              Open day route in Maps
            </a>
          )}
        </div>
      </div>

      {/* Two-Column Split Layout */}
      <div className="trip-map-layout">
        {/* Left Column: Synchronized stop list + unmapped footer */}
        <section className="trip-map-panel" aria-label="Trip stops">
          <div>
            <div className="trip-map-panel-header">
              <h2>{headingLabel}</h2>
              <span className="trip-map-count">
                {mappedStops.length === 1 ? "1 mapped stop" : `${mappedStops.length} mapped stops`}
              </span>
            </div>

            {mappedStops.length === 0 ? (
              <p className="trip-map-empty-list">
                No geocoded stops for this view yet. Stops with street addresses appear below and
                still launch one-tap directions.
              </p>
            ) : (
              <div className="trip-map-stops" data-testid="mapped-stops-list">
                {mappedStops.map((stop, index) => {
                  const b = stop.booking;
                  const provisional = b.status !== "booked";
                  const isSelected = b.id === selectedStopId;
                  const timePrefix = formatStopClock(b);
                  const subParts = [
                    stop.address,
                    b.confirmationNumberMasked ? `conf ${b.confirmationNumberMasked}` : null,
                    stayLabelOf(b),
                  ].filter(Boolean);

                  return (
                    <div
                      key={b.id}
                      className={[
                        "trip-map-stop-row",
                        provisional && "is-planned",
                        isSelected && "is-selected",
                      ]
                        .filter(Boolean)
                        .join(" ")}
                      data-testid="mapped-stop-row"
                    >
                      <button
                        type="button"
                        className="trip-map-stop-trigger"
                        aria-pressed={isSelected}
                        onClick={() => setSelectedStopId(b.id)}
                      >
                        <span className="trip-map-stop-badge" aria-hidden="true">
                          {index + 1}
                        </span>
                        <span className="trip-map-stop-copy">
                          <span className="trip-map-stop-title">
                            {timePrefix ? `${timePrefix} · ${b.title}` : b.title}
                            {provisional && (
                              <span className="trip-map-stop-status">
                                ({b.status === "draft" ? "Draft" : "Planned"})
                              </span>
                            )}
                          </span>
                          {subParts.length > 0 && (
                            <span className="trip-map-stop-sub">{subParts.join(" · ")}</span>
                          )}
                        </span>
                      </button>
                      <DirectionsLink target={stop.target} compact stopPropagation />
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Unmapped Stops Footer */}
          {unmappedStops.length > 0 && (
            <div className="trip-map-unmapped" data-testid="unmapped-stops">
              <div className="trip-map-unmapped-head">
                <MapPin size={14} aria-hidden="true" />
                <span>
                  {unmappedStops.length === 1
                    ? "1 unmapped stop"
                    : `${unmappedStops.length} unmapped stops`}
                </span>
              </div>
              <ul className="trip-map-unmapped-list">
                {unmappedStops.map((stop) => {
                  const b = stop.booking;
                  const canGeocode = Boolean(resolveGeocodableQuery(b));
                  const isEditing = editingCoordId === b.id;
                  const feedback = coordFeedback[b.id];

                  return (
                    <li key={b.id} className="trip-map-unmapped-item">
                      <div className="trip-map-unmapped-row">
                        <span className="trip-map-unmapped-title">
                          {b.kind === "flight" ? (
                            <AirplaneTakeoff size={14} aria-hidden="true" />
                          ) : (
                            <MapPin size={14} aria-hidden="true" />
                          )}
                          <span>{b.title}</span>
                        </span>
                        <div className="trip-map-unmapped-actions">
                          {stop.target && <DirectionsLink target={stop.target} compact />}
                          {geocodingEnabled && canWrite && !offline && canGeocode && (
                            <button
                              type="button"
                              className="btn btn-ghost"
                              style={{ padding: "2px 7px", fontSize: "var(--text-2xs)" }}
                              disabled={retryingId === b.id}
                              onClick={() => void retryGeocode(b)}
                            >
                              <ArrowClockwise size={12} aria-hidden="true" />{" "}
                              {retryingId === b.id ? "Locating…" : "Retry"}
                            </button>
                          )}
                          {canWrite && !offline && (
                            <button
                              type="button"
                              className="btn btn-ghost"
                              style={{ padding: "2px 7px", fontSize: "var(--text-2xs)" }}
                              onClick={() => {
                                if (isEditing) {
                                  setEditingCoordId(null);
                                } else {
                                  setEditingCoordId(b.id);
                                  setLatInput(
                                    b.latitude !== null && b.latitude !== undefined
                                      ? String(b.latitude)
                                      : "",
                                  );
                                  setLngInput(
                                    b.longitude !== null && b.longitude !== undefined
                                      ? String(b.longitude)
                                      : "",
                                  );
                                }
                              }}
                            >
                              {isEditing ? "Cancel" : "Set pin"}
                            </button>
                          )}
                        </div>
                      </div>
                      {stop.address && <div className="trip-map-unmapped-addr">{stop.address}</div>}
                      {isEditing && (
                        <form
                          className="trip-map-coord-form"
                          onSubmit={(event) => {
                            event.preventDefault();
                            void saveManualCoordinates(b.id);
                          }}
                        >
                          <input
                            type="text"
                            inputMode="decimal"
                            className="input"
                            aria-label={`Latitude for ${b.title}`}
                            placeholder="Latitude"
                            value={latInput}
                            onChange={(e) => setLatInput(e.target.value)}
                          />
                          <input
                            type="text"
                            inputMode="decimal"
                            className="input"
                            aria-label={`Longitude for ${b.title}`}
                            placeholder="Longitude"
                            value={lngInput}
                            onChange={(e) => setLngInput(e.target.value)}
                          />
                          <button
                            type="submit"
                            className="btn btn-primary"
                            style={{ padding: "4px 10px", fontSize: "var(--text-xs)" }}
                            disabled={coordBusy}
                          >
                            Save
                          </button>
                        </form>
                      )}
                      {feedback && (
                        <p className="trip-map-inline-msg" role="status">
                          {feedback}
                        </p>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </section>

        {/* Right Column: Interactive Leaflet map, unconfigured state, or graceful offline fallback */}
        <section className="trip-map-canvas-wrap" aria-label="Interactive trip map">
          {offline ? (
            <div className="trip-map-offline" data-testid="map-offline-fallback">
              <div className="trip-map-offline-card" role="status">
                <WifiSlash size={28} aria-hidden="true" />
                <h3>Map tiles unavailable offline</h3>
                <p>
                  You are offline. Cached stops and plain-text addresses remain available in the
                  stop list beside this panel.
                </p>
              </div>
            </div>
          ) : !configuredTileUrl ? (
            <>
              <div className="trip-map-offline" data-testid="map-tiles-unconfigured">
                <div className="trip-map-offline-card" role="status">
                  <MapPin size={28} aria-hidden="true" />
                  <h3>Map unavailable</h3>
                  <p>
                    The interactive map isn't enabled for this workspace. Your stops, addresses, and
                    one-tap Directions links remain available in the stop list beside this panel.
                  </p>
                </div>
              </div>

              {selectedStop && (
                <div
                  className="trip-map-popover"
                  role="dialog"
                  aria-label={selectedStop.booking.title}
                  data-testid="map-stop-popover"
                >
                  <div className="trip-map-popover-top">
                    <h3 className="trip-map-popover-title">{selectedStop.booking.title}</h3>
                    <button
                      type="button"
                      className="trip-map-popover-close"
                      aria-label="Close stop popover"
                      onClick={() => setSelectedStopId(null)}
                    >
                      <X size={14} aria-hidden="true" />
                    </button>
                  </div>
                  <p className="trip-map-popover-time">
                    {formatPopoverSubtitle(selectedStop.booking)}
                  </p>
                  {selectedStop.address && (
                    <p className="trip-map-popover-addr">{selectedStop.address}</p>
                  )}
                  <div className="trip-map-popover-actions">
                    {(() => {
                      const href = selectedStop.target
                        ? buildDirectionsUrl(selectedStop.target, provider)
                        : null;
                      return href ? (
                        <a
                          href={href}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="btn btn-primary"
                          style={{ textDecoration: "none" }}
                        >
                          Directions
                        </a>
                      ) : null;
                    })()}
                    {onBookingClick && (
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => onBookingClick(selectedStop.booking)}
                      >
                        View details
                      </button>
                    )}
                  </div>
                </div>
              )}
            </>
          ) : (
            <>
              <div
                ref={mapContainerRef}
                className="trip-map-canvas"
                data-testid="leaflet-map-container"
              />

              <div className="trip-map-legend" aria-hidden="true">
                <span className="trip-map-legend-item">
                  <span className="trip-map-legend-dot trip-map-legend-dot--confirmed" />
                  Confirmed
                </span>
                <span className="trip-map-legend-item">
                  <span className="trip-map-legend-dot trip-map-legend-dot--planned" />
                  Planned
                </span>
              </div>

              <div className="trip-map-zoom">
                <button type="button" onClick={() => mapRef.current?.zoomIn()}>
                  <span aria-hidden="true">+</span>
                  <SrOnly>Zoom in</SrOnly>
                </button>
                <button type="button" onClick={() => mapRef.current?.zoomOut()}>
                  <span aria-hidden="true">−</span>
                  <SrOnly>Zoom out</SrOnly>
                </button>
              </div>

              {selectedStop && (
                <div
                  className="trip-map-popover"
                  role="dialog"
                  aria-label={selectedStop.booking.title}
                  data-testid="map-stop-popover"
                >
                  <div className="trip-map-popover-top">
                    <h3 className="trip-map-popover-title">{selectedStop.booking.title}</h3>
                    <button
                      type="button"
                      className="trip-map-popover-close"
                      aria-label="Close stop popover"
                      onClick={() => setSelectedStopId(null)}
                    >
                      <X size={14} aria-hidden="true" />
                    </button>
                  </div>
                  <p className="trip-map-popover-time">
                    {formatPopoverSubtitle(selectedStop.booking)}
                  </p>
                  {selectedStop.address && (
                    <p className="trip-map-popover-addr">{selectedStop.address}</p>
                  )}
                  <div className="trip-map-popover-actions">
                    {(() => {
                      const href = selectedStop.target
                        ? buildDirectionsUrl(selectedStop.target, provider)
                        : null;
                      return href ? (
                        <a
                          href={href}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="btn btn-primary"
                          style={{ textDecoration: "none" }}
                        >
                          Directions
                        </a>
                      ) : null;
                    })()}
                    {onBookingClick && (
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => onBookingClick(selectedStop.booking)}
                      >
                        View details
                      </button>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </section>
      </div>
    </div>
  );
}

function formatShortDayPill(date: string): string {
  return new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${date}T00:00:00Z`));
}

function formatLongDayLabel(date: string): string {
  return new Intl.DateTimeFormat("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${date}T00:00:00Z`));
}

function stayLabelOf(booking: Booking): string | null {
  if (booking.itineraryPosition === "start") return "Check in";
  if (booking.itineraryPosition === "end") return "Check out";
  if (booking.itineraryPosition === "ongoing") return "Staying";
  return null;
}

function formatStopClock(booking: Booking): string | null {
  if (!booking.startsAt || !booking.startsAtTz) return null;
  return formatTimeInZone(booking.startsAt, booking.startsAtTz);
}

function formatPopoverSubtitle(booking: Booking): string {
  const parts: string[] = [];
  const stay = stayLabelOf(booking);
  if (stay) parts.push(stay);
  if (booking.startsAt && booking.startsAtTz) {
    const time = formatTimeInZone(booking.startsAt, booking.startsAtTz);
    const abbr = new Intl.DateTimeFormat("en-US", {
      timeZone: booking.startsAtTz,
      timeZoneName: "short",
    })
      .formatToParts(new Date(booking.startsAt))
      .find((p) => p.type === "timeZoneName")?.value;
    parts.push(abbr ? `${time} ${abbr}` : time);
  }
  if (booking.status !== "booked") {
    parts.push(booking.status === "draft" ? "Draft" : "Planned");
  }
  return parts.length > 0 ? parts.join(" · ") : "Scheduled stop";
}
