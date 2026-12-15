export type AuthView = "signin" | "signup" | "verify" | "email-code" | "forgot" | "reset";

export const SIGNUP_PATH = "/signup";
export const FORGOT_PASSWORD_PATH = "/forgot-password";
const AUTH_PATHS = new Set([SIGNUP_PATH, FORGOT_PASSWORD_PATH, "/signin"]);

/** Which screen a signed-out visitor lands on, from the address they opened. */
export function initialAuthView(pathname: string): AuthView {
  if (pathname === SIGNUP_PATH) return "signup";
  if (pathname === FORGOT_PASSWORD_PATH) return "forgot";
  return "signin";
}

/** Where to go after signing in: back to the page that needed it, never to an auth screen. */
export function returnPath(
  loc: Pick<Location, "pathname" | "search" | "hash"> = window.location,
): string {
  if (AUTH_PATHS.has(loc.pathname)) return "/";
  const params = new URLSearchParams(loc.search);
  params.delete("auth_error");
  const search = params.toString();
  return `${loc.pathname}${search ? `?${search}` : ""}${loc.hash}`;
}
