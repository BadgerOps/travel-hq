/**
 * Same-origin BroadcastChannel sync for cross-tab sign-ins (e.g. a magic link
 * opened in a new browser tab while the original /trip-invite tab still holds
 * its tab-scoped sessionStorage token).
 */
export const AUTH_SYNC_CHANNEL = "travelhq.auth";

export type AuthSyncEvent = { type: "signed-in" };

export function notifyAuthSignedIn(): void {
  if (typeof BroadcastChannel === "undefined") return;
  try {
    const channel = new BroadcastChannel(AUTH_SYNC_CHANNEL);
    channel.postMessage({ type: "signed-in" } satisfies AuthSyncEvent);
    channel.close();
  } catch {
    // BroadcastChannel unavailable or blocked in this context.
  }
}

export function subscribeAuthSignedIn(onSignedIn: () => void): () => void {
  if (typeof BroadcastChannel === "undefined") return () => {};
  try {
    const channel = new BroadcastChannel(AUTH_SYNC_CHANNEL);
    const handleMessage = (event: MessageEvent<unknown>) => {
      const data = event.data as Partial<AuthSyncEvent> | null;
      if (data?.type === "signed-in") {
        onSignedIn();
      }
    };
    channel.addEventListener("message", handleMessage);
    return () => {
      channel.removeEventListener("message", handleMessage);
      channel.close();
    };
  } catch {
    return () => {};
  }
}
