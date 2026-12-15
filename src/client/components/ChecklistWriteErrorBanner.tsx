import { SrOnly } from "./SrOnly.js";

/**
 * Dismissible alert banner shown when a checklist write fails without
 * unmounting the existing list.
 */
export function ChecklistWriteErrorBanner({
  onDismiss,
  marginBottom = 12,
}: {
  onDismiss: () => void;
  marginBottom?: number;
}) {
  return (
    <div className="card-meta warning" role="alert" style={{ marginBottom }}>
      <span>That change didn't save. Try again.</span>
      <button type="button" className="btn btn-secondary btn-icon" onClick={onDismiss}>
        <span aria-hidden="true">×</span>
        <SrOnly>dismiss</SrOnly>
      </button>
    </div>
  );
}
