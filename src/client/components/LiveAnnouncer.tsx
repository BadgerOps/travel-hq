import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

export type Politeness = "polite" | "assertive";
export type AnnounceFn = (message: string, politeness?: Politeness) => void;

const noopAnnounce: AnnounceFn = () => {};

const LiveAnnouncerContext = createContext<AnnounceFn>(noopAnnounce);

/**
 * Returns a stable callback for announcing transient status or alert messages
 * through the persistent `.sr-only` live regions mounted in `Shell`.
 *
 * When called outside `LiveAnnouncerProvider` (for example in unit tests or
 * standalone landing screens like `InviteLanding`), this returns a safe no-op.
 */
export function useAnnounce(): AnnounceFn {
  return useContext(LiveAnnouncerContext);
}

/**
 * Mounts two persistent visually hidden live-region containers (`role="status"`
 * polite and `role="alert"` assertive) so assistive technologies register them
 * once at page load and reliably announce subsequent text updates.
 *
 * Repeated identical announcements are supported by clearing the target slot
 * synchronously and writing the new text on the next animation frame.
 */
export function LiveAnnouncerProvider({ children }: { children: ReactNode }) {
  const [politeMessage, setPoliteMessage] = useState("");
  const [assertiveMessage, setAssertiveMessage] = useState("");
  const politeFrame = useRef<number | null>(null);
  const assertiveFrame = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (politeFrame.current !== null) cancelAnimationFrame(politeFrame.current);
      if (assertiveFrame.current !== null) cancelAnimationFrame(assertiveFrame.current);
    };
  }, []);

  const announce = useCallback<AnnounceFn>((message, politeness = "polite") => {
    const trimmed = message.trim();
    if (!trimmed) return;

    if (politeness === "assertive") {
      if (assertiveFrame.current !== null) {
        cancelAnimationFrame(assertiveFrame.current);
      }
      setAssertiveMessage("");
      assertiveFrame.current = requestAnimationFrame(() => {
        assertiveFrame.current = null;
        setAssertiveMessage(trimmed);
      });
      return;
    }

    if (politeFrame.current !== null) {
      cancelAnimationFrame(politeFrame.current);
    }
    setPoliteMessage("");
    politeFrame.current = requestAnimationFrame(() => {
      politeFrame.current = null;
      setPoliteMessage(trimmed);
    });
  }, []);

  return (
    <LiveAnnouncerContext.Provider value={announce}>
      {children}
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
      >
        {politeMessage}
      </div>
      <div
        role="alert"
        aria-live="assertive"
        aria-atomic="true"
        className="sr-only"
      >
        {assertiveMessage}
      </div>
    </LiveAnnouncerContext.Provider>
  );
}
