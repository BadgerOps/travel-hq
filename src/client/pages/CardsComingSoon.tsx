import { Link } from "wouter";
import {
  ArrowLeft,
  CreditCard,
  ShieldCheck,
  Sparkle,
  TrendUp,
} from "@phosphor-icons/react";
import "./cards.css";

const UPCOMING_FEATURES = [
  {
    Icon: CreditCard,
    title: "Credit card perks & expiring credits",
    body: "Track annual travel credits, free hotel nights, and lounge perks across your household — with automatic reminders before credits go unused.",
  },
  {
    Icon: TrendUp,
    title: "Points, miles & cents-per-point math",
    body: "Keep airline and hotel balances alongside your trips and compare cash vs. points options side by side on your trip Decision Board.",
  },
  {
    Icon: Sparkle,
    title: "Smart “which card should I use?” suggestions",
    body: "See the best card in your household wallet for flights, hotels, and rental cars right as you log a booking.",
  },
  {
    Icon: ShieldCheck,
    title: "Card travel protections on your Travel Packet",
    body: "Tie each booking to its paying card so primary rental car coverage, trip-delay terms, and benefits hotlines print automatically with your itinerary.",
  },
] as const;

export function CardsComingSoon() {
  return (
    <section className="cards-coming-soon" aria-labelledby="cards-coming-soon-title">
      <div className="hero-idle cards-coming-soon-hero">
        <span className="tag tag-accent">Coming soon</span>
        <h1 id="cards-coming-soon-title" className="cards-coming-soon-title heading-banner">
          Cards &amp; Points Optimizer
        </h1>
        <p className="text-muted cards-coming-soon-lead">
          Travel HQ is focused first on effortless family trip planning — shared
          itineraries, email imports, cancellation alerts, and printable travel
          packets. Our Cards &amp; Points Optimizer is next up.
        </p>
        <div className="cards-coming-soon-actions">
          <Link href="/trips" className="btn btn-primary">
            <ArrowLeft size={15} aria-hidden="true" />
            Back to Trips
          </Link>
        </div>
      </div>

      <div className="grid-cards cards-coming-soon-grid">
        {UPCOMING_FEATURES.map(({ Icon, title, body }) => (
          <article key={title} className="card cards-coming-soon-item">
            <div className="cards-coming-soon-item-head">
              <span className="cards-coming-soon-icon" aria-hidden="true">
                <Icon size={18} />
              </span>
              <h2 className="card-title">{title}</h2>
            </div>
            <p className="card-body">{body}</p>
          </article>
        ))}
      </div>
    </section>
  );
}
