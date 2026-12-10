import { Component, type ReactNode } from "react";

interface ChunkErrorBoundaryProps {
  children: ReactNode;
  /** Reset the error state when navigating to a different route or tab. */
  resetKey?: string;
  /** Optional reload handler (defaults to window.location.reload). */
  onReload?: () => void;
}

interface ChunkErrorBoundaryState {
  hasError: boolean;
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
      return (
        <div role="alert" className="card" style={{ padding: 20, marginBlock: 16 }}>
          <p style={{ margin: "0 0 12px" }}>
            Couldn't load this view. You may be offline, or a newer version of Travel HQ is
            available.
          </p>
          <button type="button" className="btn btn-secondary" onClick={this.handleReload}>
            Reload
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
