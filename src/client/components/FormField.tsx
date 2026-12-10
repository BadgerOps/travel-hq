import { useId } from "react";

export interface FormFieldControlProps {
  id: string;
  "aria-describedby"?: string;
  "aria-invalid"?: true;
  required?: true;
  "aria-required"?: true;
}

export interface FormFieldProps {
  label: React.ReactNode;
  id?: string;
  error?: string | null;
  hint?: React.ReactNode;
  hintClassName?: string;
  required?: boolean;
  /** Optional additional element IDs to append to aria-describedby. */
  describedBy?: string;
  className?: string;
  children: (props: FormFieldControlProps) => React.ReactNode;
}

/**
 * Shared accessible form-field wrapper.
 *
 * Uses React `useId()` to generate deterministic IDs for the control, inline
 * error message, and optional hint text, exposing `id`, `aria-describedby`
 * (error ID first, then hint ID), `aria-invalid`, `required`, and
 * `aria-required` via a render prop so any native `<input>`, `<select>`, or
 * `<textarea>` binds cleanly without `React.cloneElement`.
 */
export function FormField({
  label,
  id,
  error,
  hint,
  hintClassName,
  required = false,
  describedBy,
  className,
  children,
}: FormFieldProps) {
  const generatedId = useId();
  const controlId = id ?? `${generatedId}-control`;
  const errorId = `${generatedId}-error`;
  const hintId = `${generatedId}-hint`;

  const hasError = typeof error === "string" && error.length > 0;
  const hasHint = hint !== undefined && hint !== null && hint !== false;

  const describedByParts: string[] = [];
  if (hasError) describedByParts.push(errorId);
  if (hasHint) describedByParts.push(hintId);
  if (describedBy) describedByParts.push(describedBy);
  const ariaDescribedBy = describedByParts.length > 0 ? describedByParts.join(" ") : undefined;

  const controlProps: FormFieldControlProps = {
    id: controlId,
    ...(ariaDescribedBy ? { "aria-describedby": ariaDescribedBy } : {}),
    ...(hasError ? { "aria-invalid": true } : {}),
    ...(required ? { required: true, "aria-required": true } : {}),
  };

  return (
    <div className={className ? `field ${className}` : "field"}>
      <label htmlFor={controlId}>{label}</label>
      {children(controlProps)}
      {hasError && (
        <p id={errorId} className="field-error">
          {error}
        </p>
      )}
      {hasHint && (
        <p
          id={hintId}
          className={
            hintClassName ? `text-muted field-hint ${hintClassName}` : "text-muted field-hint"
          }
        >
          {hint}
        </p>
      )}
    </div>
  );
}

export interface FieldGroupProps {
  legend: React.ReactNode;
  error?: string | null;
  hint?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}

/**
 * Semantic `<fieldset>` + `<legend>` wrapper for multi-control groups (such as
 * traveler toggle buttons or visibility switches) so screen readers announce
 * the group label without pointing a `<label htmlFor>` at a non-labelable div.
 */
export function FieldGroup({ legend, error, hint, className, children }: FieldGroupProps) {
  const generatedId = useId();
  const errorId = `${generatedId}-error`;
  const hintId = `${generatedId}-hint`;

  const hasError = typeof error === "string" && error.length > 0;
  const hasHint = hint !== undefined && hint !== null && hint !== false;

  const describedByParts: string[] = [];
  if (hasError) describedByParts.push(errorId);
  if (hasHint) describedByParts.push(hintId);
  const ariaDescribedBy = describedByParts.length > 0 ? describedByParts.join(" ") : undefined;

  return (
    <fieldset
      className={className ? `field-group ${className}` : "field-group"}
      aria-describedby={ariaDescribedBy}
    >
      <legend>{legend}</legend>
      {children}
      {hasError && (
        <p id={errorId} className="field-error">
          {error}
        </p>
      )}
      {hasHint && (
        <p id={hintId} className="text-muted field-hint">
          {hint}
        </p>
      )}
    </fieldset>
  );
}

/**
 * Moves keyboard focus to the first control in `container` whose `name`
 * attribute matches one of the invalid field keys (in DOM order of `fieldNames`).
 */
export function focusFirstInvalid(
  container: HTMLElement | null,
  fieldNames: readonly string[],
): void {
  if (!container) return;
  for (const name of fieldNames) {
    const target = container.querySelector<HTMLElement>(
      `[name="${CSS.escape ? CSS.escape(name) : name}"]`,
    );
    if (target) {
      target.focus();
      return;
    }
  }
}
