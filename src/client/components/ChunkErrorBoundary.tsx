import {
  Component,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useState,
  type ComponentType,
  type LazyExoticComponent,
  type ReactNode,
} from "react";

interface ChunkErrorBoundaryProps {
  children: ReactNode;
  /** Reset the error state when navigating to a different route or tab. */
  resetKey?: string;
  /** Optional reload/retry handler (defaults to window.location.reload). */
  onReload?: () => void;
  /** Label for the reload/retry action button (defaults to "Reload"). */
  reloadLabel?: string;
  /** Optional dismiss handler (e.g. close a modal when its chunk fails to load). */
  onDismiss?: () => void;
  /** Render the error card in a fixed centered overlay so modal chunk failures stay visible. */
  modal?: boolean;
}

interface ChunkErrorBoundaryState {
  hasError: boolean;
}

function ModalAlertOverlay({
  onDismiss,
  children,
}: {
  onDismiss?: () => void;
  children: ReactNode;
}) {
  useEffect(() => {
    if (!onDismiss) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onDismiss();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onDismiss]);

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 100,
        display: "grid",
        placeItems: "center",
        padding: 16,
        background: "rgba(0, 0, 0, 0.45)",
      }}
    >
      {children}
    </div>
  );
}

/**
 * Catches failed dynamic imports (e.g. uncached route/tab chunk while offline
 * or stale hashed chunk after a new deployment) so the shell stays usable and
 * the user gets a clear reload action instead of a blank crash.
 */
export class ChunkErrorBoundary extends Component<
  ChunkErrorBoundaryProps,
  ChunkErrorBoundaryState
> {
  override state: ChunkErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ChunkErrorBoundaryState {
    return { hasError: true };
  }

  override componentDidUpdate(prevProps: ChunkErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false });
    }
  }

  private handleReload = () => {
    if (this.props.onReload) {
      this.props.onReload();
    } else {
      window.location.reload();
    }
  };

  override render() {
    if (this.state.hasError) {
      const card = (
        <div
          role="alert"
          className="card"
          style={{
            padding: 20,
            marginBlock: this.props.modal ? 0 : 16,
            ...(this.props.modal ? { maxWidth: 420, width: "100%" } : null),
          }}
        >
          <p style={{ margin: "0 0 12px" }}>
            Couldn't load this view. You may be offline, or a newer version of Travel HQ is
            available.
          </p>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="button" className="btn btn-secondary" onClick={this.handleReload}>
              {this.props.reloadLabel ?? "Reload"}
            </button>
            {this.props.onDismiss && (
              <button type="button" className="btn btn-ghost" onClick={this.props.onDismiss}>
                Close
              </button>
            )}
          </div>
        </div>
      );
      if (this.props.modal) {
        return <ModalAlertOverlay onDismiss={this.props.onDismiss}>{card}</ModalAlertOverlay>;
      }
      return card;
    }
    return this.props.children;
  }
}

/**
 * Renders a lazy-loaded component inside a ChunkErrorBoundary that retries the
 * dynamic import() in place without reloading the page (preserving in-memory
 * state such as one-time tokens already stripped from window.location).
 */
export function RetryableChunk<P extends object>({
  load,
  render,
  fallback,
  reloadLabel = "Try again",
  onDismiss,
  modal,
}: {
  load: () => Promise<{ default: ComponentType<P> }>;
  render: (Component: LazyExoticComponent<ComponentType<P>>) => ReactNode;
  fallback?: ReactNode;
  reloadLabel?: string;
  onDismiss?: () => void;
  modal?: boolean;
}) {
  const [attempt, setAttempt] = useState(0);
  const [LazyComponent, setLazyComponent] = useState<LazyExoticComponent<ComponentType<P>>>(() =>
    lazy(load),
  );

  const handleRetry = useCallback(() => {
    setLazyComponent(() => lazy(load));
    setAttempt((n) => n + 1);
  }, [load]);

  return (
    <ChunkErrorBoundary
      resetKey={String(attempt)}
      onReload={handleRetry}
      reloadLabel={reloadLabel}
      onDismiss={onDismiss}
      modal={modal}
    >
      <Suspense
        fallback={
          fallback ?? (
            <p className="text-muted" role="status">
              Loading…
            </p>
          )
        }
      >
        {render(LazyComponent)}
      </Suspense>
    </ChunkErrorBoundary>
  );
}
