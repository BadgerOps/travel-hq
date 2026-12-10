import type { CSSProperties, ReactNode, Ref } from "react";

export type StatusMessageVariant = "status" | "alert";

/**
 * Shared inline feedback primitive with live-region semantics:
 * - `variant="status"` applies `role="status"` (polite updates and notices).
 * - `variant="alert"` applies `role="alert"` (assertive error messages).
 */
export function StatusMessage({
  variant = "status",
  as = "p",
  className,
  style,
  title,
  tabIndex,
  ref,
  children,
}: {
  variant?: StatusMessageVariant;
  as?: "p" | "span" | "div";
  className?: string;
  style?: CSSProperties;
  title?: string;
  tabIndex?: number;
  ref?: Ref<HTMLElement>;
  children: ReactNode;
}) {
  const resolvedClassName = className ?? (variant === "alert" ? "warning" : "text-muted");
  if (as === "span") {
    return (
      <span
        ref={ref as Ref<HTMLSpanElement>}
        role={variant}
        className={resolvedClassName}
        style={style}
        title={title}
        tabIndex={tabIndex}
      >
        {children}
      </span>
    );
  }
  if (as === "div") {
    return (
      <div
        ref={ref as Ref<HTMLDivElement>}
        role={variant}
        className={resolvedClassName}
        style={style}
        title={title}
        tabIndex={tabIndex}
      >
        {children}
      </div>
    );
  }
  return (
    <p
      ref={ref as Ref<HTMLParagraphElement>}
      role={variant}
      className={resolvedClassName}
      style={style}
      title={title}
      tabIndex={tabIndex}
    >
      {children}
    </p>
  );
}

/**
 * Shared muted loading indicator with `role="status"` so assistive
 * technologies announce asynchronous loading progress politely (WCAG ARIA22).
 */
export function LoadingState({
  label = "Loading…",
  as = "p",
  className = "text-muted",
  style,
}: {
  label?: string;
  as?: "p" | "span" | "div";
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <StatusMessage variant="status" as={as} className={className} style={style}>
      {label}
    </StatusMessage>
  );
}
