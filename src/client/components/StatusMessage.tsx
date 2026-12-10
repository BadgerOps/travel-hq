import type { CSSProperties, ReactNode } from "react";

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
  children,
}: {
  variant?: StatusMessageVariant;
  as?: "p" | "span" | "div";
  className?: string;
  style?: CSSProperties;
  title?: string;
  children: ReactNode;
}) {
  const Tag = as;
  const resolvedClassName = className ?? (variant === "alert" ? "warning" : "text-muted");
  return (
    <Tag role={variant} className={resolvedClassName} style={style} title={title}>
      {children}
    </Tag>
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
