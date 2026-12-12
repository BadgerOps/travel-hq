import type { D1Migration } from "@cloudflare/vitest-plugin";

// `env` from cloudflare:test is typed as `Cloudflare.Env`, an ambient
// namespace declared (empty, for merging) by @cloudflare/workers-types. This
// file is a module (it imports a type), so the augmentation must go through
// `declare global` to reach the ambient namespace rather than a module-scoped
// one.
declare global {
  namespace Cloudflare {
    interface Env {
      DB: D1Database;
      AI: Ai;
      BLOBS: R2Bucket;
      TRIP_PHOTOS: R2Bucket;
      ENCRYPTION_KEY: string;
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}
