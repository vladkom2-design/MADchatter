/**
 * Shared URL policy for the browser-facing, server-owned API.
 *
 * In production the Dashboard should normally use a same-origin reverse proxy.
 * VITE_SERVER_API_URL is an explicit opt-in for a separate HTTPS API origin.
 */
export function resolveServerApiUrl(path: string, apiBaseUrl?: string): string {
  if (!path.startsWith("/") || path.startsWith("//")) {
    throw new Error("Server API paths must be absolute-path references");
  }

  const configuredBase = apiBaseUrl ?? import.meta.env?.VITE_SERVER_API_URL ?? "";
  if (!configuredBase.trim()) return path;

  const base = new URL(configuredBase);
  if (
    !["http:", "https:"].includes(base.protocol) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    (base.pathname !== "/" && base.pathname !== "")
  ) {
    throw new Error("VITE_SERVER_API_URL must be an HTTP(S) origin without path or credentials");
  }
  if (base.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(base.hostname)) {
    throw new Error("Server API must use HTTPS outside localhost");
  }
  return new URL(path, base.origin).toString();
}
