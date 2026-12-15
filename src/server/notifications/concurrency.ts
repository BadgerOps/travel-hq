/**
 * How many push requests may be in flight at once.
 *
 * Eight. Not one (a household with four devices and forty reminders would
 * serialise into minutes of wall clock inside a scheduled invocation with a
 * CPU and duration budget), and not unbounded (a thousand simultaneous
 * `fetch`es to `fcm.googleapis.com` is how a Worker earns a 429 that then
 * costs the *live* subscriptions their delivery, and workerd caps concurrent
 * subrequests anyway). Eight keeps a realistic sweep — tens of pushes — inside
 * a second or two while staying far below anything a push service would treat
 * as abuse.
 *
 * Applied at BOTH levels: across due notifications, and across the devices of
 * one user. The worst case is therefore bounded at 8 × 8 in-flight requests.
 */
export const DEFAULT_CONCURRENCY = 8;

/**
 * Run `worker` over `items` with at most `limit` in flight.
 *
 * Deliberately not `Promise.all(items.map(...))`: that is unbounded fan-out,
 * and the whole reason a concurrency limit exists here is that the work is
 * network calls to somebody else's service. Also deliberately not a queue
 * library — this is nine lines and one shared cursor.
 */
export async function mapWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const width = Math.max(1, Math.min(limit, items.length));
  let cursor = 0;
  const lanes = Array.from({ length: width }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      await worker(items[index]!);
    }
  });
  await Promise.all(lanes);
}
