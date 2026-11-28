/// <reference types="vite/client" />

declare const __APP_VERSION__: string;

interface ImportMetaEnv {
  /** Optional origin of the server-owned MADchatter API; leave empty to use same-origin proxying. */
  readonly VITE_SERVER_API_URL?: string;
  readonly VITE_KICK_CLIENT_ID?: string;
  readonly VITE_KICK_PUSHER_KEY?: string;
  readonly VITE_JOYSTICK_CLIENT_ID?: string;
  readonly VITE_JOYSTICK_CLIENT_SECRET?: string;
  readonly VITE_JOYSTICK_TOKEN_PROXY?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
