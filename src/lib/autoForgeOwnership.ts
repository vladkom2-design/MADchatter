/**
 * Twitch AutoForge is owned by the server Runtime. Browser automation remains
 * available only to legacy platforms while they are being migrated.
 */
export function shouldRunBrowserAutoForge(platform: string | null | undefined): boolean {
  return platform !== "twitch";
}
