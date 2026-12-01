/**
 * Trip cover photos in the TRIP_PHOTOS bucket.
 *
 * Moved here from routes/trips.ts when issue #95 confined every R2 bucket
 * call to src/server/storage/ (see tests/server/architecture.test.ts). The
 * object layout is unchanged — `trip-covers/{householdId}/{tripId}` — so
 * photos uploaded before the move keep resolving. Unlike TenantBlobStore
 * these are not DEK-sealed: a cover photo is a user-chosen decorative image
 * streamed straight back to the browser with its content type, and the route
 * only reaches this after TripRepo has proved the trip is in the caller's
 * household.
 */

const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function tripPhotoKey(householdId: string, tripId: string): string {
  if (!SEGMENT_RE.test(householdId) || !SEGMENT_RE.test(tripId)) {
    throw new Error("Invalid trip photo key segment");
  }
  return `trip-covers/${householdId}/${tripId}`;
}

export class TripPhotoStore {
  constructor(
    private readonly bucket: R2Bucket,
    private readonly householdId: string,
  ) {}

  get(tripId: string): Promise<R2ObjectBody | null> {
    return this.bucket.get(tripPhotoKey(this.householdId, tripId));
  }

  async put(tripId: string, body: ReadableStream, contentType: string): Promise<void> {
    await this.bucket.put(tripPhotoKey(this.householdId, tripId), body, {
      httpMetadata: { contentType },
    });
  }
}
