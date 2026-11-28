import { streamCompanion } from "./lib/streamCompanion";
import React, { useEffect, useRef, useCallback, Suspense, lazy } from 'react';
import { ForgeLayout } from './components/ForgeLayout';
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from './components/ui/command';
import { useAppStore } from './store';
import { cn } from './lib/utils';
import { toast } from 'sonner';
import { useAutoForge } from './hooks/useAutoForge';
import { useMultiBotOrchestrator } from './hooks/useMultiBotOrchestrator';
import { useAutoMemory } from './hooks/useAutoMemory';
import { useVoiceCommands } from './hooks/useVoiceCommands';
import { AutoForgeHUD } from './components/AutoForgeHUD';
import { AnimatedBackground } from './components/AnimatedBackground';
import { CosmoTechBackground } from './components/CosmoTechBackground';
import { CorruptureBackground } from './components/CorruptureBackground';
import { MentionOverlay } from './components/MentionOverlay';
import { StatusBar } from './components/StatusBar';
import { ShortcutHelp } from './components/ShortcutHelp';
import { useBotToggleShortcuts } from './hooks/useBotToggleShortcuts';
import { WelcomeOverlay } from './components/WelcomeOverlay';
import { ModeWelcomeOverlay } from './components/ModeWelcomeOverlay';
import { StudioDiscoveryOverlay } from './components/StudioDiscoveryOverlay';
import { CoreActivationCelebration } from './components/CoreMode';
import { RageCursor } from './components/RageCursor';
import { EasterEggs } from './components/EasterEggs';
import { MobileAdvisory } from './components/MobileAdvisory';
import { StudioGateOverlay } from './components/StudioGateOverlay';
import { useIsMobile, useIsMobileOrTouch } from './hooks/useMediaQuery';
import { useStudioAvailable, useStudioAvailabilitySync } from './hooks/useMediaQuery';
import { getKeys } from './lib/keys';
import { getServerTwitchIdentity, refreshServerTwitchAuth } from './lib/serverTwitchAuth';
import { connectServerChat } from './lib/serverChat';
import { recordTwitchMessageId, clearTwitchMessageIdCache } from './lib/twitchReplyCache';
import { recordIncomingMessage, markAsBotMessage } from './lib/conversationThread';
import { roomModel } from './lib/roomModel';
import { perception } from './lib/perceptionLiveness';
import { usePerceptionLiveness } from './hooks/usePerceptionLiveness';
import { useEpisodicMemory } from './hooks/useEpisodicMemory';
import { semanticCoordination } from './lib/semanticCoordination';
import { participation } from './lib/participationAwareness';
import { useRoomModel } from './hooks/useRoomModel';
import { KickChatClient, kickSendManager, fetchKickMetadata, getKickSession } from './lib/kick';
import { JoystickChatClient, joystickSendManager, getJoystickBasicAuthKey, getJoystickSession, getJoystickBotUsername } from './lib/joystick';
import { sendManualMessage } from './lib/manualSend';
import { playMessageSound, setAudioOutputSink, setSoundUrl, setSoundVolume } from './lib/sound';
import { playSfx, initSfxAudioContext } from './lib/sfx';
import { primeMentionAlertAudio } from './lib/attentionAudio';
import { handleIncomingDirectMentions, resetDirectMentionHandling } from './lib/mentionHandling';
import { createChatMessage } from './lib/chatUtils';
import { getR34lRecognitionSet } from './lib/r34lAdaptation';
import type { ChatMessage } from './types';
import { classifySentiment } from './lib/sentiment';
import { requestNotificationPermission, notifyMention } from './lib/notifications';
import { messageQueue, startQueueProcessor } from './lib/messageQueue';
import { SelfSabotageHUD } from './components/SelfSabotageHUD';
import { triggerSelfSabBotAge } from './lib/selfSabotage';
import { isSelfSabotageShortcut } from './lib/selfSabotageTriggers';

// Lazy-load heavy panels/overlays — only loaded when opened, reducing initial bundle on mobile.
// Twitch self messages are identified by the server's sanitized EventSub
// projection. Kick and Joystick echo sent messages through their browser
// read connections, so those are still filtered by the local bot identities.
function ownBotUsernames(platform: "twitch" | "kick" | "joystick"): Set<string> {
  const names = new Set<string>();
  const sessionUser =
    platform === "twitch" ? getServerTwitchIdentity()?.username
    : platform === "kick" ? getKickSession()?.username
    : getJoystickBotUsername() || undefined;
  if (sessionUser) names.add(sessionUser.toLowerCase());
  for (const b of useAppStore.getState().bots) {
    if (b.platform === platform && b.session?.username) {
      names.add(b.session.username.toLowerCase());
    }
  }
  return names;
}

const AutoForgeReport = lazy(() => import('./components/AutoForgeReport').then(m => ({ default: m.AutoForgeReport })));
const TutorialWalkthrough = lazy(() => import('./components/TutorialWalkthrough').then(m => ({ default: m.TutorialWalkthrough })));
const MemoryPanel = lazy(() => import('./components/MemoryPanel').then(m => ({ default: m.MemoryPanel })));
const AnalyticsPanel = lazy(() => import('./components/AnalyticsPanel').then(m => ({ default: m.AnalyticsPanel })));
const VisualHistoryOverlay = lazy(() => import('./components/VisualHistoryOverlay').then(m => ({ default: m.VisualHistoryOverlay })));
const ServerApplicationPanel = lazy(() => import('./components/ServerApplicationPanel').then(m => ({ default: m.ServerApplicationPanel })));

export default function App() {
  const [openCommand, setOpenCommand] = React.useState(false);
  const [konamiActive, setKonamiActive] = React.useState(false);
  const [maxRageShake, setMaxRageShake] = React.useState(false);
  const [maxRageSettled, setMaxRageSettled] = React.useState(false);
  const isMobile = useIsMobile();
  const isMobileOrTouch = useIsMobileOrTouch();
  // Keep the module-level STUDIO capability flag in sync with the viewport
  // and handle live shrink/expand transitions (auto-fallback to CORE on
  // shrink, no auto-snap on expand). Mounted once at the app root.
  useStudioAvailabilitySync();
  const studioAvailable = useStudioAvailable();
  const lightMode = useAppStore((s) => s.lightThemeActive);
  const colorTheme = useAppStore((s) => s.theme);
  const superchargeActive = useAppStore((s) => s.superchargeActive);
  // Portals (tooltips, welcome, toasts) live outside the app wrapper.
  useEffect(() => {
    const root = document.documentElement;
    // Supercharge theme takes precedence over everything (it's an Easter egg).
    root.classList.toggle('dark', !lightMode && !superchargeActive);
    root.classList.toggle('light-theme', lightMode && !superchargeActive);
    root.classList.toggle('cosmotech', colorTheme === 'cosmotech' && !superchargeActive);
    root.classList.toggle('corrupture', colorTheme === 'corrupture' && !superchargeActive);
    root.classList.toggle('supercharge-theme', superchargeActive);
    root.style.colorScheme = superchargeActive ? 'dark' : (lightMode ? 'light' : 'dark');
    return () => {
      root.classList.remove('dark', 'light-theme', 'cosmotech', 'corrupture', 'supercharge-theme');
      root.style.removeProperty('color-scheme');
    };
  }, [lightMode, colorTheme, superchargeActive]);
  const { 
    clearAllContext, 
    setVariants, 
    streamMetadata,
    updateStreamMetadata,
    markUserBanned,
    variants,
    setTmiReadState,
    setTmiSendState,
    incrementMessagesReceived,
    platform,
    theme,
    setTheme,
    lightThemeActive,
    messageSoundEnabled,
    audioOutputDeviceId,
    customSoundUrl,
    soundVolume,
    hypeLevel,
    cursorTrailEnabled,
    sessionRevision,
  } = useAppStore();

  const authTick = useAppStore((s) => s.authTick);
  const kickClientRef = useRef<KickChatClient | null>(null);
  const joystickClientRef = useRef<JoystickChatClient | null>(null);

  // Chat message batching buffer — flushes every 500ms to reduce re-renders on fast chat
  const chatBatchRef = useRef<ChatMessage[]>([]);
  const chatBatchTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  useEffect(() => {
    chatBatchTimerRef.current = setInterval(() => {
      const batch = chatBatchRef.current;
      if (batch.length > 0) {
        chatBatchRef.current = [];
        useAppStore.getState().appendChatLogBatch(batch);
      }
    }, 500);
    return () => {
      if (chatBatchTimerRef.current) clearInterval(chatBatchTimerRef.current);
      // Flush any remaining
      const batch = chatBatchRef.current;
      if (batch.length > 0) {
        chatBatchRef.current = [];
        useAppStore.getState().appendChatLogBatch(batch);
      }
    };
  }, []);

  // Helper: queue a chat message for batched append
  const queueChatMessage = useCallback((msg: ChatMessage) => {
    chatBatchRef.current.push(msg);
    // If buffer gets too large, flush immediately
    if (chatBatchRef.current.length >= 50) {
      const batch = chatBatchRef.current;
      chatBatchRef.current = [];
      useAppStore.getState().appendChatLogBatch(batch);
    }
  }, []);

  // Expose joystick client globally for send manager to access
  useEffect(() => {
    window.__joystickChatClient = joystickClientRef.current;
  });

  // Refs to avoid re-subscribing keyboard listener on every variant change
  const variantsRef = useRef(variants);
  variantsRef.current = variants;
  const channelRef = useRef(streamMetadata?.channelName);
  channelRef.current = streamMetadata?.channelName;

  // Initialize AutoForge loop (legacy single-bot; self-disables in multi-bot mode)
  useAutoForge();
  // Perception Liveness: canonical lane-health engine (tick + store mirror;
  // sensor notes flow through store actions + the chat chokepoint above,
  // never through React renders).
  usePerceptionLiveness();
  // Room Model: perception → Room State + Moment Timeline (ticks + mirrors
  // the shared engine; sensor notes flow through store actions + the chat
  // chokepoint above, never through React renders).
  useRoomModel();
  // Episodic Memory: closed Moments → bounded Episodes (the "what happened?"
  // layer). Ticks + mirrors the shared engine; retained episodes archive per
  // channel and restore on switch-back. Sparse AI synthesis stays
  // rate-limited, session-guarded, and failure-tolerant.
  useEpisodicMemory();
  // Multi-bot orchestrator (no-op unless multiBotEnabled === true). Returns JSX
  // that mounts one useAutoForgeBot loop per active+authenticated bot — MUST be
  // rendered, otherwise the per-bot AutoForge loops never run.
  const multiBotLoops = useMultiBotOrchestrator();
  // 1–9 shortcuts to toggle each bot on/off (no-op unless multi-bot is engaged)
  useBotToggleShortcuts();
  useAutoMemory();

  // Voice commands system
  const voiceCommands = useVoiceCommands();
  useEffect(() => {
    window.__voiceCommands = voiceCommands;
  }, [voiceCommands]);

  // Easter egg class listeners (konami rainbow + max-rage shake)
  useEffect(() => {
    const onKonami = (e: Event) => setKonamiActive((e as CustomEvent).detail.active);
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    const onMaxRage = (e: Event) => {
      const active = (e as CustomEvent).detail.active;
      setMaxRageShake(active);
      if (active) {
        // After 5s of intense shaking, settle into the periodic rumble
        setMaxRageSettled(false);
        if (settleTimer) clearTimeout(settleTimer);
        settleTimer = setTimeout(() => setMaxRageSettled(true), 5000);
      } else {
        if (settleTimer) clearTimeout(settleTimer);
        setMaxRageSettled(false);
      }
    };
    window.addEventListener('easter-egg-konami', onKonami);
    window.addEventListener('easter-egg-max-rage', onMaxRage);
    return () => {
      window.removeEventListener('easter-egg-konami', onKonami);
      window.removeEventListener('easter-egg-max-rage', onMaxRage);
      if (settleTimer) clearTimeout(settleTimer);
    };
  }, []);

  // 1. Load deepgram key from localStorage on startup
  useEffect(() => {
    const keys = getKeys();
    if (keys.deepgramKey) {
      localStorage.setItem('VITE_DEEPGRAM_API_KEY', keys.deepgramKey);
    }
  }, []);

  // 1b. Restore audio output device and custom sound URL on startup
  useEffect(() => {
    if (audioOutputDeviceId) {
      setAudioOutputSink(audioOutputDeviceId);
    }
    if (customSoundUrl) {
      setSoundUrl(customSoundUrl);
    }
    setSoundVolume(soundVolume);
  }, [audioOutputDeviceId, customSoundUrl, soundVolume]);

  // 1c. Initialize SFX audio context on first user interaction
  useEffect(() => {
    const init = () => {
      initSfxAudioContext();
      primeMentionAlertAudio();
    };
    window.addEventListener('click', init, { once: true });
    window.addEventListener('keydown', init, { once: true });
    return () => {
      window.removeEventListener('click', init);
      window.removeEventListener('keydown', init);
    };
  }, []);

  useEffect(() => {
    resetDirectMentionHandling();
  }, [sessionRevision, platform, streamMetadata?.channelName]);

  // 1d. Request notification permission & start message queue processor
  useEffect(() => {
    const { desktopNotificationsEnabled } = useAppStore.getState();
    if (desktopNotificationsEnabled) requestNotificationPermission();
    const stopQueue = startQueueProcessor();
    const unsubQueue = messageQueue.onDepthChange((depth) => {
      useAppStore.getState().setMessageQueueDepth(depth);
    });
    return () => { stopQueue(); unsubQueue(); };
  }, []);

  // 1e. Desktop notification permission toggle watcher
  const desktopNotificationsEnabled = useAppStore((s) => s.desktopNotificationsEnabled);
  useEffect(() => {
    if (desktopNotificationsEnabled) requestNotificationPermission();
  }, [desktopNotificationsEnabled]);

  // Helper: process incoming chat message (sentiment + activity + chatter stats + keyword triggers)
  const processIncomingMessage = async (username: string, text: string, platform: string, badges: string[] = [], r34lMeta?: {
    isReply?: boolean;
    replyTargetUsername?: string | null;
    messageId: string;
    receivedAt: number;
    nativeEmotes?: string[];
    channel: string;
    revision: number;
  }) => {
    const state = useAppStore.getState();
    if (r34lMeta) {
      handleIncomingDirectMentions({
        messageId: r34lMeta.messageId,
        username,
        text,
        receivedAt: r34lMeta.receivedAt,
        channel: r34lMeta.channel,
        platform,
        sessionRevision: r34lMeta.revision,
        replyTargetUsername: r34lMeta.replyTargetUsername,
      });
    }
    // Classify sentiment
    const { label, score } = classifySentiment(text);
    state.addSentimentReading({ timestamp: Date.now(), label, score, username, text });
    // Room Model: normalized chat signal (sentiment carried — no recompute).
    // Own-bot messages never reach here (filtered at the platform handlers),
    // so this is human/foreign chat only.
    {
      const botUsername = platform === 'kick' ? window.__kickSession?.username : platform === 'joystick' ? window.__joystickSession?.username : getServerTwitchIdentity()?.username;
      const isMention = [...ownBotUsernames(state.platform)].some((name) => text.toLowerCase().includes(name));
      roomModel.noteChat({ username, text, sentimentLabel: label, isMention });
      // Perception Liveness: valid inbound chat output — own-bot messages are
      // filtered before this chokepoint, so this is human/foreign chat only.
      perception.noteChatInput();
      streamCompanion.note({ kind: "human", text: `${username}: ${text}`, at: Date.now() });
      // Semantic coordination ledger — human chat is attributed so speaker
      // balance, saturation, and thread health stay human-primary (bot-only
      // chatter can never manufacture human momentum).
      semanticCoordination.noteHumanChat({
        channel: state.streamMetadata.channelName,
        username,
        text,
        sentimentLabel: label,
      });
      // Participation awareness: human chat with speaker attribution. The
      // streamer (username === channel) can issue explicit quiet/resume
      // instructions — those override inferred annoyance with provenance.
      participation.noteHumanChat({
        channel: state.streamMetadata.channelName,
        username,
        text,
        isMention,
        isStreamer: !!state.streamMetadata.channelName &&
          username.toLowerCase() === state.streamMetadata.channelName.trim().toLowerCase(),
      });
    }
    // R34L community style learning — each live message ingested exactly once.
    // Own-bot echoes never reach here (filtered at the platform handlers), and
    // the store action re-verifies session identity (revision+platform+channel)
    // so a late message from a previous visit can never update the current one.
    if (r34lMeta) {
      const recog = getR34lRecognitionSet(state.streamMetadata.channelName);
      state.noteR34lObservation({
        username,
        text,
        platform: state.platform,
        channel: r34lMeta.channel,
        revision: r34lMeta.revision,
        isReply: r34lMeta.isReply,
        nativeEmotes: r34lMeta.nativeEmotes,
        knownEmotes: recog.known,
        emoteMetadataAvailable: recog.metadataAvailable,
        botUsernames: [...ownBotUsernames(state.platform)],
      });
    }
    // Record chat activity for heatmap
    state.recordChatActivity();
    // Update chatter leaderboard stats
    const botUsername = platform === 'kick' ? window.__kickSession?.username : platform === 'joystick' ? window.__joystickSession?.username : getServerTwitchIdentity()?.username;
    const isMention = botUsername ? text.toLowerCase().includes(botUsername.toLowerCase()) : false;
    state.updateChatterStats(username, label, isMention, badges);

    // Evaluate keyword trigger rules
    const rules = useAppStore.getState().keywordTriggerRules;
    for (const rule of rules) {
      if (!rule.enabled) continue;
      let matched = false;
      try {
        if (rule.isRegex) {
          const flags = rule.caseSensitive ? '' : 'i';
          matched = new RegExp(rule.pattern, flags).test(text);
        } else {
          matched = rule.caseSensitive
            ? text.includes(rule.pattern)
            : text.toLowerCase().includes(rule.pattern.toLowerCase());
        }
      } catch { /* invalid regex — skip */ }
      if (matched) {
        useAppStore.getState().incrementTriggerMatch(rule.id);
        if (rule.actions.toast) {
          toast.warning(`Trigger: ${rule.label}`, { description: `${username}: ${text.slice(0, 80)}` });
        }
        if (rule.actions.notify && useAppStore.getState().desktopNotificationsEnabled) {
          notifyMention(username, `[${rule.label}] ${text}`);
        }
        if (rule.actions.sound) {
          playSfx('mention_alert');
        }
        if (rule.actions.forceAutoForge) {
          window.dispatchEvent(new CustomEvent("autoforge-force-check"));
        }
      }
    }
  };

  // 2. Real-time chat ingestion (Twitch via server SSE; Kick/Joystick via their platform connections)
  useEffect(() => {
    const channel = streamMetadata?.channelName;
    if (!channel) return;

    let cancelled = false;

    if (platform === 'joystick') {
      const basicAuthKey = getJoystickBasicAuthKey();
      if (!basicAuthKey) {
        console.error('App.tsx: Joystick basic auth key not configured — cannot connect WebSocket');
        setTmiReadState('error');
        return;
      }
      const joystickClient = new JoystickChatClient(basicAuthKey);
      joystickClientRef.current = joystickClient;

      joystickClient.onMessage((username, content, meta) => {
        // Our own sends echo back through the room feed — the send pipeline
        // already appends a styled selfSent entry, so skip the duplicate.
        const botName = getJoystickBotUsername();
        if (ownBotUsernames('joystick').has(username.toLowerCase())) {
          if (messageSoundEnabled && botName && username.toLowerCase() === botName.toLowerCase()) playMessageSound();
          return;
        }
        const incoming = createChatMessage(username, content, 'joystick');
        if (meta?.messageId) incoming.id = meta.messageId;
        queueChatMessage(incoming);
        incrementMessagesReceived();
        processIncomingMessage(username, content, 'joystick', [], {
          messageId: incoming.id,
          receivedAt: incoming.timestamp,
          replyTargetUsername: meta?.replyTargetUsername,
          channel,
          revision: useAppStore.getState().sessionRevision,
        });
      });

      joystickClient.onStateChange((state) => {
        console.log('[App.tsx] Joystick state change:', state);
        setTmiReadState(state as any);
        if (state === 'connected') playSfx('connect');
        else if (state === 'disconnected' || state === 'error') playSfx('disconnect');
      });

      setTmiReadState('connecting');
      const connectTimer = setTimeout(() => {
        if (cancelled) return;
        console.log('App.tsx: Connecting Joystick WebSocket to channel:', channel);
        joystickClient.connect(channel).catch((err) => {
          if (!cancelled) {
            console.error('Joystick WebSocket connection failed:', err);
            setTmiReadState('error');
          }
        });
        window.__joystickChatClient = joystickClient;
      }, 100);

      return () => {
        cancelled = true;
        clearTimeout(connectTimer);
        joystickClient.disconnect();
        joystickClientRef.current = null;
        window.__joystickChatClient = null;
        setTmiReadState('disconnected');
      };
    }

    if (platform === 'kick') {
      const kickClient = new KickChatClient();
      kickClientRef.current = kickClient;

      kickClient.onMessage((username, content, meta) => {
        // Our own sends echo back through the room feed — the send pipeline
        // already appends a styled selfSent entry, so skip the duplicate.
        if (ownBotUsernames('kick').has(username.toLowerCase())) return;
        const incoming = createChatMessage(username, content, 'kick');
        if (meta?.messageId) incoming.id = meta.messageId;
        queueChatMessage(incoming);
        incrementMessagesReceived();
        processIncomingMessage(username, content, 'kick', [], {
          messageId: incoming.id,
          receivedAt: incoming.timestamp,
          replyTargetUsername: meta?.replyTargetUsername,
          channel,
          revision: useAppStore.getState().sessionRevision,
        });
      });

      kickClient.onStateChange((state) => {
        setTmiReadState(state as any);
        if (state === 'connected') playSfx('connect');
        else if (state === 'disconnected' || state === 'error') playSfx('disconnect');
      });

      setTmiReadState('connecting');
      const connectTimer = setTimeout(() => {
        if (cancelled) return;
        console.log("App.tsx: Connecting Kick WebSocket to channel:", channel);
        kickClient.connect(channel).catch((err) => {
          if (!cancelled) {
            console.error("Kick WebSocket connection failed:", err);
            setTmiReadState('error');
          }
        });
      }, 100);

      return () => {
        cancelled = true;
        clearTimeout(connectTimer);
        kickClient.disconnect();
        kickClientRef.current = null;
        setTmiReadState('disconnected');
      };
    }

    // Twitch chat is owned by Runtime. Dashboard receives sanitized outbox
    // events over credentialed SSE and never opens an IRC/TMI connection.
    const twitchIdentity = getServerTwitchIdentity();
    if (!twitchIdentity) {
      setTmiReadState('disconnected');
      setTmiSendState('disconnected');
      return;
    }

    const revision = useAppStore.getState().sessionRevision;
    let lastReadState: 'connected' | 'connecting' | 'disconnected' | 'error' = 'connecting';
    setTmiReadState('connecting');
    setTmiSendState('connecting');

    const connection = connectServerChat({
      onMessage: (event) => {
        if (cancelled || useAppStore.getState().sessionRevision !== revision) return;
        const message = event.message;
        const username = message.chatterUserName || message.chatterUserLogin;
        const messageId = message.messageId || event.chatMessageId;
        const replyParentId = message.reply?.parentMessageId ?? null;

        if (messageId) {
          recordTwitchMessageId(message.chatterUserLogin || username, messageId);
          recordIncomingMessage(messageId, username, message.text, replyParentId);
        }

        const ownMessage = message.isMe ||
          ownBotUsernames('twitch').has(message.chatterUserLogin.toLowerCase());
        if (ownMessage) {
          if (messageId) markAsBotMessage(messageId);
          if (messageSoundEnabled) playMessageSound();
          return;
        }

        const emotes: Record<string, number[][]> = {};
        let offset = 0;
        for (const fragment of message.fragments) {
          if (fragment.emoteId && fragment.text) {
            const ranges = emotes[fragment.emoteId] ?? [];
            ranges.push([offset, offset + fragment.text.length - 1]);
            emotes[fragment.emoteId] = ranges;
          }
          offset += fragment.text.length;
        }

        const incoming = createChatMessage(username, message.text, 'twitch', Object.keys(emotes).length ? emotes : undefined);
        incoming.id = messageId || incoming.id;
        const timestamp = Date.parse(message.timestamp);
        incoming.timestamp = Number.isFinite(timestamp) ? timestamp : Date.now();
        incoming.badges = message.badges.map((badge) => badge.setId);

        queueChatMessage(incoming);
        incrementMessagesReceived();
        const receivedAt = Date.parse(message.receivedAt);
        processIncomingMessage(username, message.text, 'twitch', incoming.badges, {
          isReply: !!message.reply,
          replyTargetUsername: message.reply?.parentUserName || message.reply?.parentUserLogin || null,
          messageId: incoming.id,
          receivedAt: Number.isFinite(receivedAt) ? receivedAt : incoming.timestamp,
          nativeEmotes: message.fragments.filter((fragment) => fragment.emoteId).map((fragment) => fragment.text),
          channel,
          revision,
        });
      },
      onStatus: (status) => {
        if (cancelled) return;
        const chatStatus = status.chatStatus.toLowerCase();
        const runtimeStatus = status.runtimeStatus.toLowerCase();
        const nextState: typeof lastReadState = status.authStatus === 'reauth_required'
          ? 'error'
          : status.available && chatStatus === 'connected'
            ? 'connected'
            : /error|failed/.test(chatStatus) || /error|failed/.test(runtimeStatus)
              ? 'error'
              : status.available || runtimeStatus === 'running'
                ? 'connecting'
                : 'disconnected';
        if (lastReadState !== nextState && nextState === 'connected') playSfx('connect');
        if (lastReadState === 'connected' && nextState !== 'connected') playSfx('disconnect');
        lastReadState = nextState;
        setTmiReadState(nextState);
        setTmiSendState(status.authStatus === 'reauth_required' ? 'error' : nextState);
        if (status.authStatus === 'reauth_required') {
          void refreshServerTwitchAuth();
        }
      },
      onAuthExpired: () => {
        if (cancelled) return;
        lastReadState = 'error';
        setTmiReadState('error');
        setTmiSendState('error');
        void refreshServerTwitchAuth();
      },
      onWarning: (code) => {
        if (!cancelled) console.warn('[server chat] warning:', code);
      },
      onConnectionError: () => {
        // Native EventSource reconnects with its Last-Event-ID. Keep the UI in
        // a connecting state rather than treating a transient reconnect as a
        // terminal provider failure.
        if (!cancelled && lastReadState !== 'connected') {
          lastReadState = 'connecting';
          setTmiReadState('connecting');
        }
      },
    });

    return () => {
      cancelled = true;
      connection.close();
      setTmiReadState('disconnected');
      setTmiSendState('disconnected');
    };
  }, [streamMetadata?.channelName, queueChatMessage, markUserBanned, incrementMessagesReceived, setTmiReadState, setTmiSendState, platform, authTick]);

  // 3. Periodic metadata polling (Twitch via decapi.me OR Kick via Kick API)
  useEffect(() => {
    const channel = streamMetadata?.channelName;
    if (!channel) return;

    const fetchMeta = async () => {
      try {
        if (platform === 'joystick') {
          // Joystick metadata is derived from WebSocket StreamEvents, not REST API.
          // No polling needed — metadata updates arrive in real-time via the chat client.
        } else if (platform === 'kick') {
          const meta = await fetchKickMetadata(channel);
          if (meta) {
            const current = useAppStore.getState().streamMetadata;
            updateStreamMetadata({
              category: meta.category || current.category,
              title: meta.title || current.title,
              viewerCount: meta.viewerCount || current.viewerCount,
            });
          }
        } else {
          const [game, title, viewers] = await Promise.all([
            fetch(`https://decapi.me/twitch/game/${channel}`).then((r) => r.text()),
            fetch(`https://decapi.me/twitch/title/${channel}`).then((r) => r.text()),
            fetch(`https://decapi.me/twitch/viewercount/${channel}`).then((r) => r.text()),
          ]);

          const current = useAppStore.getState().streamMetadata;
          updateStreamMetadata({
            category: !game.includes("User not found") ? game : current.category,
            title: !title.includes("User not found") ? title : current.title,
            viewerCount: !viewers.includes("User not found") && !isNaN(parseInt(viewers))
              ? parseInt(viewers)
              : current.viewerCount,
          });
        }
      } catch (e) {
        console.error("App.tsx: metadata fetch failed", e);
      }
    };

    fetchMeta();
    const interval = setInterval(fetchMeta, 60000);
    return () => clearInterval(interval);
  }, [streamMetadata?.channelName, platform]);

  // Twitch send status is reported by the server chat session and send adapter.
  // Kick and Joystick retain their existing browser-side transport managers.
  useEffect(() => {
    if (platform === 'twitch') return;
    const manager = platform === 'joystick' ? joystickSendManager : kickSendManager;
    setTmiSendState(manager.getState() as any);
    return manager.onStateChange((state) => setTmiSendState(state as any));
  }, [setTmiSendState, platform]);

  // 5. Keyboard Shortcuts listener (Ctrl+K palette & hotkeys F, C, S, A, R, H, Q, W, E)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || e.isComposing) return;
      const target = e.target instanceof HTMLElement ? e.target : null;

      // Secret desktop activation. It intentionally uses the existing global
      // shortcut architecture but never fires from a typing/editing surface.
      if (isSelfSabotageShortcut(e) && !(target?.closest('input, textarea, select, [role="dialog"]') || target?.isContentEditable)) {
        e.preventDefault();
        void triggerSelfSabBotAge({ source: 'desktop_easter_egg', force: true });
        return;
      }
      // Toggle Command Palette (⌘K / Ctrl+K)
      if (e.key === 'k' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        setOpenCommand((open) => !open);
        playSfx('palette_open');
        return;
      }

      // Toggle Supercharge Mode (Ctrl+Shift+S) — Easter egg hotkey. Can't use
      // the typed-word trigger because "supercharge" contains letters (s, p,
      // c, h, a, r) that collide with single-key hotkeys. Dispatches an event
      // that EasterEggs.tsx handles for the toggle + visual feedback.
      if (e.key.toLowerCase() === 's' && e.shiftKey && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent('easter-egg-supercharge-toggle'));
        return;
      }

      if (e.ctrlKey || e.metaKey || e.altKey) return;

      // Skip single-key shortcuts when user is typing or using a dialog
      if (target && (target.closest('input, textarea, select, [role="dialog"]') || target.isContentEditable)) {
        return;
      }

      // Hotkey: Esc = Dismiss mention overlay
      if (e.key === 'Escape') {
        window.dispatchEvent(new CustomEvent('mention-overlay-dismiss'));
        return;
      }

      // Hotkey: F = Forge
      if (e.key.toLowerCase() === 'f') {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent('forge-trigger'));
        return;
      }

      // Hotkey: C = Capture (skip if Ctrl/Cmd held — allow copy)
      if (!e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'c') {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent('capture-trigger'));
        return;
      }

      // Hotkey: S = Send Focused/Top variant
      if (e.key.toLowerCase() === 's') {
        e.preventDefault();
        handleSendTopVariant();
        return;
      }

      // Hotkey: A = Toggle AutoForge
      if (e.key.toLowerCase() === 'a') {
        e.preventDefault();
        const s = useAppStore.getState();
        const newVal = !s.autoForgeEnabled;
        s.setAutoForgeEnabled(newVal);
        s.addAutoForgeEvent({
          timestamp: Date.now(),
          type: "enable_disable",
          severity: "medium",
          summary: `AutoForge ${newVal ? "enabled" : "disabled"}`,
          details: { enabled: newVal },
        });
        toast.success(`AutoForge is now ${newVal ? 'enabled' : 'disabled'}`);
        playSfx(newVal ? 'autoforge_on' : 'autoforge_off');
        return;
      }

      // Hotkey: H = Toggle AutoForge HUD
      if (e.key.toLowerCase() === 'h') {
        e.preventDefault();
        const s = useAppStore.getState();
        const isOpening = !s.isAutoForgeHUDOpen;
        s.setIsAutoForgeHUDOpen(isOpening);
        playSfx(isOpening ? 'hud_open' : 'hud_close');
        return;
      }

      // Hotkey: T = Cycle Theme (default → cosmotech → corrupture → default)
      if (e.key.toLowerCase() === 't') {
        e.preventDefault();
        const s = useAppStore.getState();
        // If Urz light theme is active, turn it off and cycle normally
        if (s.lightThemeActive) {
          s.setLightThemeActive(false);
        }
        const themes: ("default" | "cosmotech" | "corrupture")[] = ["default", "cosmotech", "corrupture"];
        const currentIdx = themes.indexOf(s.theme);
        const nextTheme = themes[(currentIdx + 1) % themes.length];
        s.setTheme(nextTheme);
        const themeName = nextTheme === "default" ? "Default" : nextTheme === "cosmotech" ? "CosmoTech™" : "Corrupture™";
        toast.success(`${themeName} theme enabled`);
        playSfx('theme_toggle');
        return;
      }

      // Hotkey: D = Toggle Analytics Dashboard
      if (e.key.toLowerCase() === 'd') {
        e.preventDefault();
        const s = useAppStore.getState();
        const isOpening = !s.analyticsPanelOpen;
        s.setAnalyticsPanelOpen(isOpening);
        playSfx(isOpening ? 'hud_open' : 'hud_close');
        return;
      }

      // Hotkey: V = Open Visual Snapshot History
      if (e.key.toLowerCase() === 'v') {
        e.preventDefault();
        const s = useAppStore.getState();
        s.setVisualHistoryOpen(true);
        playSfx('hud_open');
        return;
      }

      // Hotkey: P = Snap a visual capture from the stream embed
      if (e.key.toLowerCase() === 'p') {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent('snap-capture'));
        playSfx('hud_open');
        return;
      }

      // Hotkey: Shift+R = Toggle R34L Typing Mode
      if (e.shiftKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'r') {
        e.preventDefault();
        const s = useAppStore.getState();
        const newVal = !s.r34lEnabled;
        s.setR34lEnabled(newVal);
        toast.success(`R34L mode is now ${newVal ? 'enabled' : 'disabled'}`);
        playSfx('theme_toggle');
        return;
      }

      // Hotkey: Q = AutoForge decision history — previous (older) page
      if (e.key.toLowerCase() === 'q') {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent('autoforge-history-prev'));
        return;
      }
      // Hotkey: W = Send the currently-viewed AutoForge decision page
      if (e.key.toLowerCase() === 'w') {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent('autoforge-history-send'));
        return;
      }
      // Hotkey: E = AutoForge decision history — next (newer) page
      if (e.key.toLowerCase() === 'e') {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent('autoforge-history-next'));
        return;
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, []);

  const handleSendTopVariant = async () => {
    if (!variantsRef.current || variantsRef.current.length === 0) {
      toast.error("No variants available. Forge a batch first!");
      return;
    }
    const topMsg = variantsRef.current[0].message;
    const channelName = channelRef.current;
    if (!channelName) {
      toast.error("No channel set. Set a channel name first.");
      return;
    }
    const toastId = toast.loading(`Sending top variant to @${channelName}...`);

    const currentPlatform = useAppStore.getState().platform;
    try {
      await sendManualMessage({ message: topMsg, channel: channelName });
      const platformLabel = currentPlatform === 'kick' ? 'Kick' : currentPlatform === 'joystick' ? 'Joystick' : 'Twitch';
      toast.success(`Sent top variant to ${platformLabel} chat!`, { id: toastId });
      playSfx('send_message');
    } catch (e: any) {
      toast.error(e.message || "Failed to send top variant", { id: toastId });
      playSfx('error');
    }
  };

  return (
    <div className={`flex flex-col h-dvh bg-[#0b0b11] text-[#e0e0e6] overflow-hidden font-sans relative z-0 ${!isMobileOrTouch && cursorTrailEnabled ? 'select-none rage-cursor-active' : ''} ${theme === 'cosmotech' ? 'cosmotech' : ''} ${theme === 'corrupture' ? 'corrupture' : ''} ${lightThemeActive ? 'light-theme' : ''} ${konamiActive ? 'konami-active' : ''} ${maxRageShake ? (maxRageSettled ? 'max-rage-shake-settled' : 'max-rage-shake') : ''}`}>
      {/* Skip link — keyboard / screen-reader accessibility */}
      <a href="#main-content" className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[200] focus:rounded-lg focus:bg-orange-500 focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-white">
        Skip to main content
      </a>
      <MobileAdvisory />
      {theme === 'cosmotech' ? <CosmoTechBackground /> : theme === 'corrupture' ? <CorruptureBackground /> : <AnimatedBackground />}
      <MentionOverlay />
      {/* B12: Hype Mode Visual Effect */}
      {hypeLevel >= 2 && <div className="hype-mode-overlay" />}
      <main id="main-content" tabIndex={-1} className="flex-1 min-h-0 min-w-0 outline-none">
      <ForgeLayout />
      </main>
      {/* Portal layer for floating panels (Multi-Bot, HUD). Lives inside the
          app's z-0 stacking context so full-screen overlays (z-50+) cover
          them like the rest of the UI. No transform/filter on ancestors, so
          children keep viewport-fixed positioning. */}
      <div id="forge-float-layer" />
      {/* Per-bot AutoForge loops (renders null; mounts the useAutoForgeBot
          instances that drive multi-bot AutoForge). */}
      {multiBotLoops}

      {/* Command Palette (⌘K) */}
      {openCommand && (
        <div className="fixed inset-0 z-[10002] flex items-start justify-center pt-[20vh] bg-black/70 backdrop-blur-md" role="dialog" aria-modal="true" aria-label="Command Palette" onClick={() => { setOpenCommand(false); playSfx('palette_close'); }} onKeyDown={(e) => { if (e.key === 'Escape') { setOpenCommand(false); playSfx('palette_close'); } }}>
          <div onClick={(e) => e.stopPropagation()} className="w-full max-w-lg">
            <Command className="rounded-2xl border border-white/[0.08] shadow-[var(--elev-4)] bg-[#131318] text-white max-w-lg overflow-hidden">
              <CommandInput placeholder="Type a command or search..." className="text-white placeholder:text-gray-500" autoFocus />
              <CommandList className="max-h-72">
                <CommandEmpty>No results found.</CommandEmpty>
                <CommandGroup heading="Actions" className="text-gray-400">
                  <CommandItem onSelect={() => { 
                    setOpenCommand(false); 
                    playSfx('palette_select');
                    window.dispatchEvent(new CustomEvent('forge-trigger')); 
                  }} className="text-white aria-selected:bg-white/10 aria-selected:text-white cursor-pointer py-2.5">
                    <span className="font-bold text-white">Forge New Batch</span> <span className="text-gray-500">(HotKey: F)</span>
                  </CommandItem>
                  <CommandItem onSelect={() => { 
                    setOpenCommand(false); 
                    playSfx('palette_select');
                    window.dispatchEvent(new CustomEvent('capture-trigger')); 
                  }} className="text-white aria-selected:bg-white/10 aria-selected:text-white cursor-pointer py-2.5">
                    <span className="font-bold text-white">Capture Browser Stream</span> <span className="text-gray-500">(HotKey: C)</span>
                  </CommandItem>
                  <CommandItem onSelect={() => { 
                    setOpenCommand(false); 
                    playSfx('palette_select');
                    handleSendTopVariant(); 
                  }} className="text-white aria-selected:bg-white/10 aria-selected:text-white cursor-pointer py-2.5">
                    <span className="font-bold text-white">Send Top Variant to Chat</span> <span className="text-gray-500">(HotKey: S)</span>
                  </CommandItem>
                  <CommandItem onSelect={() => { 
                    setOpenCommand(false); 
                    playSfx('palette_select');
                    const s = useAppStore.getState();
                    const newVal = !s.autoForgeEnabled;
                    s.setAutoForgeEnabled(newVal);
                    s.addAutoForgeEvent({ timestamp: Date.now(), type: "enable_disable", severity: "medium", summary: `AutoForge ${newVal ? "enabled" : "disabled"}`, details: { enabled: newVal } });
                    toast.success(`AutoForge is now ${newVal ? 'enabled' : 'disabled'}`);
                    playSfx(newVal ? 'autoforge_on' : 'autoforge_off');
                  }} className="text-white aria-selected:bg-white/10 aria-selected:text-white cursor-pointer py-2.5">
                    <span className="font-bold text-white">Toggle AutoForge</span> <span className="text-gray-500">(HotKey: A)</span>
                  </CommandItem>
                  <CommandItem onSelect={() => { 
                    setOpenCommand(false); 
                    playSfx('palette_select');
                    const s = useAppStore.getState();
                    const newVal = !s.r34lEnabled;
                    s.setR34lEnabled(newVal);
                    toast.success(`R34L mode is now ${newVal ? 'enabled' : 'disabled'}`);
                  }} className="text-white aria-selected:bg-white/10 aria-selected:text-white cursor-pointer py-2.5">
                    <span className="font-bold text-white">Toggle R34L Typing Mode</span> <span className="text-gray-500">(HotKey: Shift+R)</span>
                  </CommandItem>
                  <CommandItem onSelect={() => { 
                    setOpenCommand(false); 
                    playSfx('palette_select');
                    const s = useAppStore.getState();
                    const newVal = !s.autoForgeDryRun;
                    s.setAutoForgeDryRun(newVal);
                    toast.success(`AutoForge Dry Run is now ${newVal ? 'enabled' : 'disabled'}`, { description: newVal ? 'Decisions will be logged but not sent.' : 'Messages will be sent as normal.' });
                  }} className="text-white aria-selected:bg-white/10 aria-selected:text-white cursor-pointer py-2.5">
                    Toggle AutoForge Dry Run Mode
                  </CommandItem>
                  <CommandItem onSelect={() => { 
                    setOpenCommand(false); 
                    playSfx('palette_select');
                    useAppStore.getState().setAnalyticsPanelOpen(true); 
                    playSfx('hud_open');
                  }} className="text-white aria-selected:bg-white/10 aria-selected:text-white cursor-pointer py-2.5">
                    Open Analytics Dashboard
                  </CommandItem>
                  <CommandItem onSelect={() => { 
                    setOpenCommand(false); 
                    playSfx('palette_select');
                    useAppStore.getState().setAnalyticsPanelOpen(true); 
                    playSfx('hud_open');
                    // Scroll to token usage section after render
                    setTimeout(() => {
                      const el = document.querySelector('[data-section="token-usage"]');
                      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    }, 100);
                  }} className="text-white aria-selected:bg-white/10 aria-selected:text-white cursor-pointer py-2.5">
                    View Token Usage (by Feature)
                  </CommandItem>
                  <CommandItem onSelect={() => { 
                    setOpenCommand(false); 
                    playSfx('palette_select');
                    useAppStore.getState().setVisualHistoryOpen(true); 
                    playSfx('hud_open');
                  }} className="text-white aria-selected:bg-white/10 aria-selected:text-white cursor-pointer py-2.5">
                    Open Visual Snapshot History
                  </CommandItem>
                  <CommandItem onSelect={() => { 
                    setOpenCommand(false); 
                    playSfx('palette_select');
                    const s = useAppStore.getState();
                    const isOpening = !s.isAutoForgeHUDOpen;
                    s.setIsAutoForgeHUDOpen(isOpening);
                    playSfx(isOpening ? 'hud_open' : 'hud_close');
                  }} className="text-white aria-selected:bg-white/10 aria-selected:text-white cursor-pointer py-2.5">
                    <span className="font-bold text-white">Toggle AutoForge HUD</span> <span className="text-gray-500">(HotKey: H)</span>
                  </CommandItem>
                  <CommandItem onSelect={() => { 
                    setOpenCommand(false); 
                    playSfx('palette_select');
                    const ta = document.querySelector('textarea[placeholder*="Custom instructions"]') as HTMLTextAreaElement;
                    if (ta) ta.focus();
                  }} className="text-white aria-selected:bg-white/10 aria-selected:text-white cursor-pointer py-2.5">
                    Focus Tuning Instructions
                  </CommandItem>
                  <CommandItem onSelect={() => { 
                    setOpenCommand(false); 
                    playSfx('palette_select');
                    useAppStore.getState().setIsAutoForgeReportOpen(true); 
                    playSfx('report_open');
                  }} className="text-white aria-selected:bg-white/10 aria-selected:text-white cursor-pointer py-2.5">
                    View AutoForge Report
                  </CommandItem>
                  <CommandItem onSelect={() => { 
                    setOpenCommand(false); 
                    playSfx('palette_select');
                    const s = useAppStore.getState();
                    // If Urz light theme is active, turn it off and cycle normally
                    if (s.lightThemeActive) {
                      s.setLightThemeActive(false);
                    }
                    const themes: ("default" | "cosmotech" | "corrupture")[] = ["default", "cosmotech", "corrupture"];
                    const currentIdx = themes.indexOf(s.theme);
                    const nextTheme = themes[(currentIdx + 1) % themes.length];
                    s.setTheme(nextTheme);
                    const themeName = nextTheme === "default" ? "Default" : nextTheme === "cosmotech" ? "CosmoTech™" : "Corrupture™";
                    toast.success(`${themeName} theme enabled`);
                    playSfx('theme_toggle');
                  }} className="text-white aria-selected:bg-white/10 aria-selected:text-white cursor-pointer py-2.5">
                    Cycle Theme (Default / CosmoTech™ / Corrupture™)
                  </CommandItem>
                </CommandGroup>
                <CommandGroup heading="Help" className="text-gray-400 border-t border-white/[0.04] pt-2">
                  {!isMobile && (
                  <>
                  <CommandItem onSelect={() => { useAppStore.getState().setInterfaceMode('core'); setOpenCommand(false); playSfx('palette_select'); toast.success('Switched to Core Mode'); }} className="text-white aria-selected:bg-white/10 aria-selected:text-white cursor-pointer py-2.5">
                    Switch to Core Mode
                  </CommandItem>
                  <CommandItem
                    onSelect={() => { useAppStore.getState().setInterfaceMode('studio'); setOpenCommand(false); playSfx('palette_select'); if (!useAppStore.getState().studioGateOpen) toast.success('Switched to Studio Mode'); }}
                    // Not `disabled` — selecting while unavailable routes
                    // through the gated setInterfaceMode → gate interstitial.
                    title={studioAvailable ? undefined : 'STUDIO needs a larger screen'}
                    className={cn("text-white aria-selected:bg-white/10 aria-selected:text-white cursor-pointer py-2.5", !studioAvailable && "opacity-50")}
                  >
                    Switch to Studio Mode
                  </CommandItem>
                  </>
                  )}
                  <CommandItem onSelect={() => { setOpenCommand(false); playSfx('palette_select'); window.dispatchEvent(new CustomEvent('welcome-open')); }} className="text-white aria-selected:bg-white/10 aria-selected:text-white cursor-pointer py-2.5">
                    Reopen Welcome Screen
                  </CommandItem>
                  {!isMobile && (
                  <CommandItem onSelect={() => { setOpenCommand(false); playSfx('palette_select'); window.dispatchEvent(new CustomEvent('tutorial-start')); }} className="text-white aria-selected:bg-white/10 aria-selected:text-white cursor-pointer py-2.5">
                    Start Tutorial Walkthrough
                  </CommandItem>
                  )}
                </CommandGroup>
                <CommandGroup heading="Management" className="text-gray-400 border-t border-white/[0.04] pt-2">
                  <CommandItem onSelect={() => { clearAllContext(); setOpenCommand(false); toast.success('Workspace context cleared'); playSfx('clear_context'); }} className="text-white aria-selected:bg-white/10 aria-selected:text-white cursor-pointer py-2.5">
                    Clear All Context
                  </CommandItem>
                  <CommandItem onSelect={() => { setVariants([]); setOpenCommand(false); toast.success('Variants cleared'); playSfx('clear_context'); }} className="text-white aria-selected:bg-white/10 aria-selected:text-white cursor-pointer py-2.5">
                    Clear Variants
                  </CommandItem>
                  <CommandItem onSelect={() => {
                    setOpenCommand(false);
                    playSfx('palette_select');
                    const json = useAppStore.getState().exportSettings();
                    const blob = new Blob([json], { type: 'application/json' });
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement('a');
                    a.href = url;
                    a.download = `autoforge-settings-${new Date().toISOString().slice(0, 10)}.json`;
                    a.click();
                    URL.revokeObjectURL(url);
                    toast.success('Settings exported');
                  }} className="text-white aria-selected:bg-white/10 aria-selected:text-white cursor-pointer py-2.5">
                    Export Settings
                  </CommandItem>
                  <CommandItem onSelect={() => {
                    setOpenCommand(false);
                    playSfx('palette_select');
                    const input = document.createElement('input');
                    input.type = 'file';
                    input.accept = 'application/json,.json';
                    input.onchange = (e: any) => {
                      const file = e.target.files?.[0];
                      if (!file) return;
                      const reader = new FileReader();
                      reader.onload = () => {
                        const ok = useAppStore.getState().importSettings(reader.result as string);
                        if (ok) toast.success('Settings imported successfully');
                        else toast.error('Failed to import settings — invalid file');
                      };
                      reader.readAsText(file);
                    };
                    input.click();
                  }} className="text-white aria-selected:bg-white/10 aria-selected:text-white cursor-pointer py-2.5">
                    Import Settings
                  </CommandItem>
                  <CommandItem onSelect={() => { setOpenCommand(false); playSfx('palette_select'); window.dispatchEvent(new CustomEvent('forge-reset-layout')); }} className="text-white aria-selected:bg-white/10 aria-selected:text-white cursor-pointer py-2.5">
                    Reset Layout to FHD Defaults
                  </CommandItem>
                </CommandGroup>
              </CommandList>
            </Command>
          </div>
        </div>
      )}

      <AutoForgeHUD />
      <Suspense fallback={null}><ServerApplicationPanel /></Suspense>
      <SelfSabotageHUD />
      <Suspense fallback={null}><AutoForgeReport /></Suspense>
      <Suspense fallback={null}><MemoryPanel /></Suspense>
      <Suspense fallback={null}><AnalyticsPanel /></Suspense>
      <Suspense fallback={null}><VisualHistoryOverlay /></Suspense>
      {!isMobile && <StatusBar />}
      <ShortcutHelp />
      {/* No separate first-run greeting: the CORE workspace hero (brand,
          tagline, channel input front and center) is the first-run surface. */}
      <WelcomeOverlay />
      {!isMobile && <ModeWelcomeOverlay />}
      {!isMobile && <StudioDiscoveryOverlay />}
      {!isMobile && <StudioGateOverlay />}
      <CoreActivationCelebration />
      {!isMobile && <Suspense fallback={null}><TutorialWalkthrough /></Suspense>}
      {!isMobileOrTouch && cursorTrailEnabled && <RageCursor />}
      <EasterEggs />
    </div>
  );
}
