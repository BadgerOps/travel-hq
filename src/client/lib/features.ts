/**
 * Client-side feature switches.
 *
 * The Cards & Points Optimizer (card portfolio, statement credits, points
 * balances, CPP comparisons, card recommendations, and card-linked travel
 * protections) is staged behind `CARDS_OPTIMIZER_ENABLED` while Travel HQ
 * launches for general family travel planning. All backend endpoints, schemas,
 * and card components remain intact so the feature can be flipped back on
 * without a migration.
 */
export const CARDS_OPTIMIZER_ENABLED = false;
