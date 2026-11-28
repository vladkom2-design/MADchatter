import type { JoystickChatClient, JoystickSession } from "./lib/joystick";
import type { KickSession } from "./lib/kick";

declare global {
  interface Window {
    __joystickChatClient: JoystickChatClient | null;
    __joystickSession?: JoystickSession;
    __kickSession?: KickSession;
    __serverTwitchIdentity?: { username: string; userId: string };
    // Multi-bot: per-bot session payloads (additive; legacy single globals above remain).
    __botSessions?: Record<string, KickSession>;
    __voiceCommands?: {
      voiceCommandsActive: boolean;
      voiceCommandsListening: boolean;
      voiceCommandsNeedsDownload: boolean;
      lastHeardCommand: string | null;
      startVoiceCommands: () => Promise<boolean>;
      stopVoiceCommands: () => void;
      confirmVoiceCommandsDownload: () => void;
      cancelVoiceCommandsDownload: () => void;
    };
  }
}

export {};
