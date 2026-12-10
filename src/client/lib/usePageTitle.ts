import { useEffect } from "react";

export const APP_TITLE = "Travel HQ";

export function formatPageTitle(pageTitle?: string | null): string {
  const trimmed = pageTitle?.trim();
  return trimmed ? `${trimmed} · ${APP_TITLE}` : APP_TITLE;
}

export function usePageTitle(pageTitle?: string | null): void {
  useEffect(() => {
    document.title = formatPageTitle(pageTitle);
  }, [pageTitle]);
}
