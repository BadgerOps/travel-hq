import type { ReactNode } from "react";

/** Visually hidden text exposed to screen readers via `.sr-only` in styles.css. */
export function SrOnly({ children, id }: { children: ReactNode; id?: string }) {
  return (
    <span id={id} className="sr-only">
      {children}
    </span>
  );
}
