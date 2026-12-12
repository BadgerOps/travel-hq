/**
 * Same-origin cross-tab sign-in notification.
 *
 * When a one-click magic link finishes signing in inside a new tab, this tells
 * any still-open `/trip-invite` sign-in tab to reload so it can immediately
 * redeem the pending trip invite token stored in its tab-scoped sessionStorage.
 *
 * Never broadcasts tokens or secrets — only a `{ type: "signed-in", next }`
 * signal.
 */
export const AUTH_SYNC_CHANNEL = "travelhq.auth";

export type AuthSyncMessage = {
  type: "signed-in";
  next: string;
};

export function broadcastSignedIn(next: string): void {
  if (typeof BroadcastChannel === "undefined") return;
  try {
    const channel = new BroadcastChannel(AUTH_SYNC_CHANNEL);
    channel.postMessage({ type: "signed-in", next } satisfies AuthSyncMessage);
    channel.close();
  } catch {
    // Ignore environments where BroadcastChannel is unavailable or blocked.
  }
}

export function subscribeSignedIn(onSignedIn: (message: AuthSyncMessage) => void): () => void {
  if (typeof BroadcastChannel === "undefined") return () => {};
  try {
    const channel = new BroadcastChannel(AUTH_SYNC_CHANNEL);
    const handler = (event: MessageEvent<unknown>) => {
      const data = event.data;
      if (
        data &&
        typeof data === "object" &&
        (data as { type?: unknown }).type === "signed-in" &&
        typeof (data as { next?: unknown }).next === "string"
      ) {
        onSignedIn(data as AuthSyncMessage);
      }
    };
    channel.addEventListener("message", handler);
    return () => {
      channel.removeEventListener("message", handler);
      channel.close();
    };
  } catch {
    return () => {};
  }
}
