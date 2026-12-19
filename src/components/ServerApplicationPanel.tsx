import React, { useCallback, useEffect, useState } from "react";
import {
  Activity, BrainCircuit, Check, ChevronDown, ChevronUp, CircleAlert,
  Clock3, Eye, EyeOff, KeyRound, RefreshCw, ShieldAlert, ShieldCheck, Trash2, Wallet, X,
} from "lucide-react";
import { toast } from "sonner";
import { cn } from "../lib/utils";
import { useAppStore } from "../store";
import { useTwitchAuth } from "../hooks/useTwitchAuth";
import {
  getServerApplicationState,
  updateServerApplicationSettings,
  type ServerApplicationState,
} from "../lib/serverApplication";
import {
  checkServerGenerationProvider,
  getServerDecisionRuntime,
  deleteServerGenerationProvider,
  getServerAIBudget,
  getServerGenerationProvider,
  saveServerGenerationProvider,
  updateServerAIBudget,
  type ServerAIBudget,
  type ServerDecisionRuntimeStatus,
  type ServerGenerationProvider,
  type ServerGenerationProviderName,
} from "../lib/serverAiOperations";

function dateLabel(value: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : "—";
}
function decisionLabel(value: string | null): string {
  if (!value) return "Решение без названия";
  const labels: Record<string, string> = {
    deliberate_silence: "Осознанное молчание",
    short_reaction: "Короткая реакция",
    emote_only: "Только эмоция",
    quick_followup: "Короткое продолжение",
    meta_observation: "Наблюдение",
    full_forge: "Полный ответ",
  };
  return labels[value] ?? value;
}
function statusLabel(value: string): string {
  const labels: Record<string, string> = {
    suppressed: "Подавлено",
    intent_created: "Ответ подготовлен",
    indeterminate: "Неопределённо",
    evaluating: "Оценивается",
    pending: "Ожидает",
    dispatching: "Отправляется",
    sent: "Отправлено",
    dropped: "Отклонено",
    unknown: "Неизвестно",
    cancelled: "Отменено",
  };
  return labels[value] ?? value;
}
function countLabel(value: number | null): string {
  return value === null ? '—' : value.toLocaleString('ru-RU');
}
function reasonLabel(value: string | null): string {
  const labels: Record<string, string> = {
    deliberate_silence: "Модель решила промолчать",
    global_stop: "Включён глобальный STOP",
    manual_mode: "Текущий режим участия запрещает ответ",
    low_confidence: "Недостаточная уверенность",
    rate_limit: "Ограничение частоты сообщений",
    action_rate_limit: "Лимит для этого типа ответа исчерпан",
    duplicate_content: "Повтор уже отправленного текста",
    duplicate_recent_message: "Слишком похожее недавнее сообщение",
    near_duplicate_bot_message: "Бот уже недавно говорил почти то же самое",
    active_human_conversation: "Ответ пропущен: участники сейчас активно общаются",
    quiet_window_active: "Временная тихая пауза ещё действует",
    invalid_candidate: "Ответ не прошёл проверку",
    channel_ai_disabled: "AI выключен для этого канала",
    provider_disabled: "Глобальный AI kill switch выключен",
    evaluation_rate_limit: "Лимит AI-оценок на канал исчерпан",
    shadow_mode: "Shadow: policy разрешила бы ответ, но сообщение не отправлялось",
    candidate_too_long: "Ответ превышает лимит длины",
    bot_authorization_unavailable: "Недоступна авторизация бота",
    chat_not_connected: "Чат не подключён",
    pipeline_skipped: "Обработка пропущена",
    missing_candidate: "Нет подходящего ответа",
    self_message: "Собственное сообщение бота",
    session_not_active: "Сессия не активна",
    evaluation_interrupted: "Оценка прервана",
    lease_lost: "Потеряна аренда сессии",
  };
  return value ? (labels[value] ?? value) : "Причина не указана";
}

export function ServerApplicationPanel() {
  const { account, loading: authLoading } = useTwitchAuth();
  const platform = useAppStore((state) => state.platform);
  const [open, setOpen] = useState(false);
  const [expandedLog, setExpandedLog] = useState(true);
  const [state, setState] = useState<ServerApplicationState | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [serverProvider, setServerProvider] = useState<ServerGenerationProvider | null>(null);
  const [serverBudget, setServerBudget] = useState<ServerAIBudget | null>(null);
  const [decisionRuntime, setDecisionRuntime] = useState<ServerDecisionRuntimeStatus | null>(null);
  const [providerForm, setProviderForm] = useState({
    provider: "openai" as ServerGenerationProviderName,
    model: "",
    apiKey: "",
    baseUrl: "",
    vision: false,
    timeoutMs: 45_000,
  });
  const [budgetDraft, setBudgetDraft] = useState("");
  const [providerSaving, setProviderSaving] = useState(false);
  const [providerChecking, setProviderChecking] = useState(false);
  const [budgetSaving, setBudgetSaving] = useState(false);
  const [showProviderKey, setShowProviderKey] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [applicationState, providerState, budgetState, decisionRuntimeState] = await Promise.all([
        getServerApplicationState(),
        getServerGenerationProvider(),
        getServerAIBudget(),
        getServerDecisionRuntime(),
      ]);
      setState(applicationState);
      setServerProvider(providerState);
      setServerBudget(budgetState);
      setDecisionRuntime(decisionRuntimeState);
      setProviderForm((current) => ({
        ...current,
        provider: providerState.provider ?? current.provider,
        model: providerState.model ?? current.model,
        baseUrl: providerState.baseUrl ?? "",
        vision: providerState.capabilities.vision,
        timeoutMs: providerState.timeoutMs ?? 45_000,
      }));
      setBudgetDraft(budgetState.monthlyLimitUsd === null ? "" : Number(budgetState.monthlyLimitUsd).toFixed(2));
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Не удалось загрузить состояние.";
      setError(message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open && !state && !loading) void refresh();
  }, [open, state, loading, refresh]);

  useEffect(() => {
    const openServerSettings = () => {
      setOpen(true);
      setError(null);
      void refresh();
    };
    window.addEventListener("open-server-ai-settings", openServerSettings);
    return () => window.removeEventListener("open-server-ai-settings", openServerSettings);
  }, [refresh]);

  const syncDashboardSettings = async () => {
    const current = useAppStore.getState();
    const config = current.config;
    setSaving(true);
    setError(null);
    try {
      const updated = await updateServerApplicationSettings({
        persona: {
          identityMode: current.botIdentityMode,
          identityStory: current.botIdentityStory,
          activePersonaId: current.activePersonaId,
          customDirectives: config.customDirectives,
          additionalInstructions: config.additionalInstructions,
          humorLevel: config.humorLevel,
          chaosLevel: config.chaosLevel,
          activeProfiles: config.activeProfiles,
          primaryProfile: config.primaryProfile,
          emoteDensity: config.emoteDensity === "minimal" || config.emoteDensity === "heavy"
            ? config.emoteDensity : "moderate",
          toxicityFilter: config.toxicityFilter === "family" || config.toxicityFilter === "unfiltered"
            ? config.toxicityFilter : "standard",
          lengthPreference: config.lengthPreference,
          generationMode: config.generationMode,
        },
        participation: {
          profile: current.participationProfile,
          manualMode: current.participationManualMode,
          awarenessEnabled: current.participationAwarenessEnabled,
          globalStop: current.botsGlobalStop,
        },
      });
      setState(updated);
      toast.success("Настройки Dashboard сохранены на сервере");
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Не удалось сохранить настройки.";
      setError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  };

  const updateAiEnabled = async (enabled: boolean) => {
    setSaving(true);
    setError(null);
    try {
      const updated = await updateServerApplicationSettings({ ai: { enabled } });
      setState(updated);
      toast.success(enabled ? "AI opt-in канала сохранён" : "AI-обработка канала выключена");
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Не удалось изменить AI opt-in.";
      setError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  };

  const updateParticipation = async (patch: {
    profile?: "standard" | "stream_companion";
    manualMode?: "auto" | "quiet" | "direct_only";
    awarenessEnabled?: boolean;
    globalStop?: boolean;
    quietUntil?: string | null;
  }) => {
    const current = useAppStore.getState();
    setSaving(true);
    setError(null);
    try {
      const updated = await updateServerApplicationSettings({ participation: patch });
      if (patch.manualMode) current.setParticipationManualMode(patch.manualMode);
      if (patch.awarenessEnabled !== undefined) current.setParticipationAwarenessEnabled(patch.awarenessEnabled);
      if (patch.globalStop !== undefined) current.setBotsGlobalStop(patch.globalStop);
      setState(updated);
      toast.success("Серверные ограничения обновлены");
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Не удалось обновить настройки.";
      setError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  };

  const saveGenerationProvider = async () => {
    setProviderSaving(true);
    setError(null);
    try {
      const updated = await saveServerGenerationProvider({
        provider: providerForm.provider,
        model: providerForm.model,
        apiKey: providerForm.apiKey,
        ...(providerForm.provider === "openai-compatible" ? { baseUrl: providerForm.baseUrl } : {}),
        vision: providerForm.vision,
        timeoutMs: providerForm.timeoutMs,
      });
      setServerProvider(updated);
      window.dispatchEvent(new CustomEvent("server-ai-settings-updated"));
      setProviderForm((current) => ({ ...current, apiKey: "" }));
      setShowProviderKey(false);
      toast.success("Конфигурация генератора сохранена на сервере. Ключ не возвращается в Dashboard.");
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Не удалось сохранить провайдера.";
      setError(message);
      toast.error(message);
    } finally {
      setProviderSaving(false);
    }
  };

  const checkGenerationProvider = async () => {
    setProviderChecking(true);
    setError(null);
    const toastId = toast.loading("Проверяем серверного AI-провайдера…", {
      description: "Будет отправлен небольшой тестовый запрос, который может тарифицироваться провайдером.",
    });
    try {
      const result = await checkServerGenerationProvider();
      const updated = await getServerGenerationProvider();
      setServerProvider(updated);
      window.dispatchEvent(new CustomEvent("server-ai-settings-updated"));
      if (result.state === "ready") {
        toast.success(`Провайдер отвечает: ${result.provider} · ${result.model}`, { id: toastId });
      } else if (result.state === "not_configured") {
        toast.error("Серверный провайдер не настроен.", { id: toastId });
      } else {
        toast.error(`Проверка провайдера не прошла: ${result.lastSafeErrorCode ?? "unknown"}`, { id: toastId });
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Не удалось проверить провайдера.";
      setError(message);
      toast.error(message, { id: toastId });
    } finally {
      setProviderChecking(false);
    }
  };

  const removeGenerationProvider = async () => {
    if (!window.confirm("Удалить серверную конфигурацию генератора? После этого ручные Forge-запросы будут заблокированы.")) return;
    setProviderSaving(true);
    setError(null);
    try {
      const updated = await deleteServerGenerationProvider();
      setServerProvider(updated);
      window.dispatchEvent(new CustomEvent("server-ai-settings-updated"));
      setProviderForm((current) => ({ ...current, apiKey: "" }));
      toast.success("Серверная конфигурация генератора удалена.");
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Не удалось удалить провайдера.";
      setError(message);
      toast.error(message);
    } finally {
      setProviderSaving(false);
    }
  };

  const saveMonthlyBudget = async () => {
    setBudgetSaving(true);
    setError(null);
    try {
      const updated = await updateServerAIBudget(budgetDraft.trim());
      setServerBudget(updated);
      window.dispatchEvent(new CustomEvent("server-ai-settings-updated"));
      setBudgetDraft(updated.monthlyLimitUsd === null ? "" : Number(updated.monthlyLimitUsd).toFixed(2));
      toast.success("Месячный AI-бюджет сохранён.");
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Не удалось сохранить AI-бюджет.";
      setError(message);
      toast.error(message);
    } finally {
      setBudgetSaving(false);
    }
  };

  if (authLoading || !account || platform !== "twitch") return null;

  const participation = state?.settings.participation ?? {};
  const participationProfile = participation.profile === "stream_companion"
    ? "stream_companion" : "standard";
  const manualMode = participation.manualMode === "quiet" || participation.manualMode === "direct_only"
    ? participation.manualMode : "auto";
  const awarenessEnabled = participation.awarenessEnabled !== false;
  const globalStop = participation.globalStop === true;
  const quietUntil = typeof participation.quietUntil === "string" ? participation.quietUntil : null;
  const quietUntilMs = quietUntil ? Date.parse(quietUntil) : Number.NaN;
  const quietWindowActive = Number.isFinite(quietUntilMs) && quietUntilMs > Date.now();
  const session = state?.session;
  const deployment = state?.deployment;
  const decisionModelReady = Boolean(
    deployment?.decisionRuntimeEnabled && decisionRuntime?.enabled && decisionRuntime.state === "ready",
  );
  const paidGeneratorReady = Boolean(
    serverProvider?.configured && serverProvider.health.state === "ready",
  );
  const costGuardReady = Boolean(serverBudget?.configured && serverBudget.rateCardAvailable);
  const mediaPolicyReady = Boolean(
    deployment?.allowTextOnlyDegradedMode ||
    (deployment?.mediaEnabled && deployment.visionEnabled && serverProvider?.capabilities.vision),
  );
  const replyPipelineReady = Boolean(
    state?.automation.enabled && decisionModelReady && paidGeneratorReady && costGuardReady && mediaPolicyReady,
  );
  const runtimeModeLabel = deployment?.applicationMode === "active"
    ? "ACTIVE · может отправлять в чат"
    : "SHADOW · оценивает, но не отправляет";
  const decisionRuntimeLabel = !deployment?.decisionRuntimeEnabled
    ? "выключена в Runtime"
    : decisionRuntime?.state === "ready"
      ? "готова"
      : decisionRuntime?.state === "model_missing"
        ? "модель не загружена"
        : decisionRuntime?.state === "unavailable"
          ? "недоступна"
          : decisionRuntime?.state === "disabled"
            ? "выключена"
            : "не проверена";
  const generatorLabel = !serverProvider?.configured
    ? "не настроен"
    : serverProvider.health.state === "ready"
      ? "проверен"
      : serverProvider.health.state === "unavailable"
        ? "ошибка проверки"
        : "нужна проверка";
  const mediaPolicyLabel = deployment?.allowTextOnlyDegradedMode
    ? "разрешён text-only fallback"
    : deployment?.mediaEnabled && deployment.visionEnabled && serverProvider?.capabilities.vision
      ? "media + Vision настроены; фактическая работа проверяется в эфире"
      : "не готова: нужен media + Vision или разрешённый text-only fallback";

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="fixed bottom-5 right-5 z-[9000] flex min-h-11 items-center gap-2 rounded-full border border-cyan-400/25 bg-[#11131b]/95 px-4 text-[11px] font-bold text-cyan-200 shadow-xl shadow-black/40 backdrop-blur transition-colors hover:border-cyan-300/50 hover:bg-[#1b202b] focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-300"
        aria-label="Открыть серверный контур MADchatter"
      >
        <BrainCircuit className="h-4 w-4" />
        Серверный контур
      </button>

      {open && (
        <div className="fixed inset-0 z-[9100] flex items-end justify-center bg-black/70 p-2 backdrop-blur-sm sm:items-center sm:p-5"
          onMouseDown={(event) => { if (event.target === event.currentTarget) setOpen(false); }}>
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="server-application-title"
            className="flex max-h-[90dvh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-cyan-400/20 bg-[#10121a] text-gray-100 shadow-2xl shadow-black/60"
          >
            <header className="flex items-center gap-3 border-b border-white/[0.07] px-4 py-3">
              <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-cyan-400/10 text-cyan-300">
                <BrainCircuit className="h-5 w-5" />
              </span>
              <div className="min-w-0 flex-1">
                <h2 id="server-application-title" className="text-sm font-bold">Серверный контур MADchatter</h2>
                <p className="truncate text-[10px] text-gray-500">
                  {account.displayName} · настройки и журнал решений
                </p>
              </div>
              <button type="button" onClick={() => setOpen(false)}
                className="flex h-10 w-10 items-center justify-center rounded-lg text-gray-400 hover:bg-white/5 hover:text-white"
                aria-label="Закрыть панель"><X className="h-4 w-4" /></button>
            </header>

            <div className="flex-1 space-y-4 overflow-y-auto p-4">
              <div className="flex items-center gap-2">
                <div className={cn("h-2 w-2 rounded-full", session?.available ? "bg-emerald-400" : "bg-amber-400")} />
                <span className="min-w-0 flex-1 truncate text-xs font-semibold">
                  {session?.available ? state?.channel?.displayName ?? "Серверная сессия активна" : "Нет активной серверной сессии"}
                </span>
                <button type="button" disabled={loading || saving} onClick={() => void refresh()}
                  className="flex min-h-10 items-center gap-1.5 rounded-lg border border-white/10 px-3 text-[10px] text-gray-300 hover:bg-white/5 disabled:opacity-40">
                  <RefreshCw className={cn("h-3 w-3", loading && "animate-spin")} /> Обновить
                </button>
              </div>

              {error && (
                <div role="alert" className="flex items-start gap-2 rounded-lg border border-amber-400/20 bg-amber-400/[0.06] p-3 text-[11px] text-amber-200">
                  <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" /> {error}
                </div>
              )}

              {state && (
                <>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                    {[
                      ["Runtime", session?.runtimeStatus ?? "—"],
                      ["Чат", session?.chatStatus ?? "—"],
                      ["Решения", session?.decisionStatus ?? "—"],
                      ["Ответы", session?.responseStatus ?? "—"],
                    ].map(([label, value]) => (
                      <div key={label} className="rounded-lg border border-white/[0.07] bg-white/[0.025] p-2">
                        <div className="text-[9px] uppercase tracking-wider text-gray-500">{label}</div>
                        <div className="mt-1 truncate text-[11px] font-semibold text-gray-200">{value}</div>
                      </div>
                    ))}
                  </div>

                  <section className="space-y-3 rounded-xl border border-white/[0.08] p-3">
                    <div className="flex items-center gap-2">
                      <ShieldCheck className="h-4 w-4 text-cyan-300" />
                      <h3 className="text-xs font-bold">Управление участием</h3>
                      <span className="ml-auto text-[9px] text-gray-500">синхронизировано с сервером</span>
                    </div>
                    <div className="grid grid-cols-3 gap-1.5">
                      {([
                        ["auto", "Авто"],
                        ["quiet", "Тихо"],
                        ["direct_only", "Только обращения"],
                      ] as const).map(([mode, label]) => (
                        <button key={mode} type="button" disabled={saving || !state.available}
                          onClick={() => void updateParticipation({ manualMode: mode })}
                          aria-pressed={manualMode === mode}
                          className={cn("min-h-11 rounded-lg border px-2 text-[10px] font-semibold transition-colors disabled:opacity-40",
                            manualMode === mode ? "border-cyan-400/40 bg-cyan-400/10 text-cyan-200" : "border-white/10 bg-white/[0.02] text-gray-400 hover:bg-white/5")}>
                          {label}
                        </button>
                      ))}
                    </div>
                    <div className="space-y-2 rounded-lg border border-white/[0.07] bg-white/[0.015] p-3">
                      <div className="text-[11px] font-semibold text-gray-200">Профиль pacing</div>
                      <div className="grid grid-cols-2 gap-1.5">
                        {([
                          ["standard", "Обычный"],
                          ["stream_companion", "Stream Companion"],
                        ] as const).map(([profile, label]) => (
                          <button key={profile} type="button" disabled={saving || !state.available}
                            onClick={() => void updateParticipation({ profile })}
                            aria-pressed={participationProfile === profile}
                            className={cn("min-h-10 rounded-lg border px-2 text-[10px] font-semibold transition-colors disabled:opacity-40",
                              participationProfile === profile
                                ? "border-cyan-400/40 bg-cyan-400/10 text-cyan-200"
                                : "border-white/10 bg-white/[0.02] text-gray-400 hover:bg-white/5")}>
                            {label}
                          </button>
                        ))}
                      </div>
                      <p className="text-[10px] leading-relaxed text-gray-500">
                        Stream Companion увеличивает паузу между основными репликами до 90 секунд,
                        разрешает не более двух коротких follow-up с интервалом 15 секунд.
                        Это только pacing-профиль: он не создаёт отдельный transcript-loop.
                      </p>
                    </div>
                    <div className="space-y-2 rounded-lg border border-violet-400/15 bg-violet-400/[0.025] p-3">
                      <div className="flex items-center justify-between gap-2 text-[11px]">
                        <span className="flex items-center gap-2 font-semibold text-gray-200">
                          <Clock3 className="h-4 w-4 text-violet-300" /> Временная тихая пауза
                        </span>
                        <span className={quietWindowActive ? "text-violet-200" : "text-gray-500"}>
                          {quietWindowActive && quietUntil ? `до ${dateLabel(quietUntil)}` : "не активна"}
                        </span>
                      </div>
                      <div className="grid grid-cols-4 gap-1.5">
                        {([5, 10, 30, 60] as const).map((minutes) => (
                          <button key={minutes} type="button" disabled={saving || !state.available}
                            onClick={() => void updateParticipation({
                              quietUntil: new Date(Date.now() + minutes * 60_000).toISOString(),
                            })}
                            className="min-h-9 rounded-md border border-violet-400/20 bg-violet-400/[0.05] px-2 text-[10px] font-semibold text-violet-100 hover:bg-violet-400/10 disabled:opacity-40">
                            {minutes} мин
                          </button>
                        ))}
                      </div>
                      {quietWindowActive && (
                        <button type="button" disabled={saving || !state.available}
                          onClick={() => void updateParticipation({ quietUntil: null })}
                          className="min-h-9 w-full rounded-md border border-white/10 px-2 text-[10px] font-semibold text-gray-300 hover:bg-white/5 disabled:opacity-40">
                          Снять паузу
                        </button>
                      )}
                      <p className="text-[10px] leading-relaxed text-gray-500">
                        Пауза блокирует необязательные ответы на сервере. Прямые @упоминания и ответы боту проходят;
                        глобальный STOP блокирует всё и имеет приоритет. Пауза автоматически заканчивается по времени.
                      </p>
                    </div>
                    <button type="button" disabled={saving || !state.available}
                      onClick={() => void updateParticipation({ awarenessEnabled: !awarenessEnabled })}
                      aria-pressed={awarenessEnabled}
                      className={cn("flex min-h-11 w-full items-center justify-between rounded-lg border px-3 text-left text-[11px] font-semibold disabled:opacity-40",
                        awarenessEnabled ? "border-cyan-400/25 bg-cyan-400/[0.05] text-cyan-100" : "border-white/10 bg-white/[0.02] text-gray-400 hover:bg-white/5")}>
                      <span className="flex items-center gap-2"><Activity className="h-4 w-4" /> Учитывать активность чата</span>
                      <span>{awarenessEnabled ? "включено" : "выключено"}</span>
                    </button>
                    <p className="text-[10px] leading-relaxed text-gray-500">
                      В режиме «Авто» сервер не запускает локальную AI-оценку для необязательного ответа,
                      если за 20 секунд поступило не менее 4 сообщений от 2 разных людей.
                      Прямое обращение к боту обходит это ограничение; Quiet, Direct-only и STOP работают независимо.
                    </p>
                    <button type="button" disabled={saving || !state.available}
                      onClick={() => void updateParticipation({ globalStop: !globalStop })}
                      aria-pressed={globalStop}
                      className={cn("flex min-h-11 w-full items-center justify-between rounded-lg border px-3 text-left text-[11px] font-bold disabled:opacity-40",
                        globalStop ? "border-red-400/30 bg-red-400/10 text-red-200" : "border-white/10 text-gray-300 hover:bg-white/5")}>
                      <span className="flex items-center gap-2"><ShieldAlert className="h-4 w-4" /> Глобальный STOP</span>
                      <span>{globalStop ? "ВКЛЮЧЁН" : "выключен"}</span>
                    </button>
                    <p className="text-[10px] leading-relaxed text-gray-500">
                      Эти ограничения сохраняются в channel_settings и повторно проверяются перед выдачей intent в Runtime.
                    </p>
                  </section>

                  <section className="space-y-2 rounded-xl border border-white/[0.08] p-3">
                    <div className="flex items-center gap-2">
                      <Activity className="h-4 w-4 text-violet-300" />
                      <h3 className="text-xs font-bold">Настройки персонажа</h3>
                    </div>
                    <p className="text-[10px] leading-relaxed text-gray-400">
                      Передать текущие persona и participation параметры из локального Dashboard в серверный профиль канала.
                      Ключи и выбранный AI-провайдер браузеру не передаются.
                    </p>
                    <button type="button" disabled={saving || !state.available} onClick={() => void syncDashboardSettings()}
                      className="flex min-h-11 w-full items-center justify-center gap-2 rounded-lg border border-violet-400/25 bg-violet-400/[0.07] px-3 text-[10px] font-bold text-violet-200 hover:bg-violet-400/[0.13] disabled:opacity-40">
                      {saving ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
                      Синхронизировать настройки Dashboard
                    </button>
                    <div className="text-[9px] text-gray-600">Последнее серверное сохранение: {dateLabel(state.settings.updatedAt)}</div>
                  </section>

                  <section className="space-y-3 rounded-xl border border-cyan-400/15 bg-cyan-400/[0.025] p-3">
                    <div className="flex items-center gap-2">
                      <KeyRound className="h-4 w-4 text-cyan-300" />
                      <h3 className="text-xs font-bold">Платный генератор на сервере</h3>
                      <span className={cn("ml-auto rounded-full border px-2 py-0.5 text-[9px]",
                        serverProvider?.configured ? "border-emerald-300/20 text-emerald-200" : "border-amber-300/20 text-amber-200")}>
                        {serverProvider?.configured ? "настроен" : "не настроен"}
                      </span>
                    </div>
                    <p className="text-[10px] leading-relaxed text-gray-400">
                      API-ключ хранится только на сервере в зашифрованном виде. Dashboard никогда не получает сохранённый ключ обратно.
                      Для изменения модели или настроек нужно повторно ввести ключ.
                    </p>
                    <p className="text-[10px] leading-relaxed text-amber-200/75">
                      Ручные Forge-операции обрабатывает Runtime worker только при <code>AI_MANUAL_FORGE_WORKER_ENABLED=true</code>.
                      По умолчанию worker выключен; после изменения deployment-переменной требуется перезапуск Runtime.
                      Dashboard не включает worker автоматически.
                    </p>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <label className="space-y-1 text-[10px] text-gray-400">
                        Провайдер
                        <select
                          value={providerForm.provider}
                          onChange={(event) => setProviderForm((current) => ({ ...current, provider: event.target.value as ServerGenerationProviderName }))}
                          className="min-h-10 w-full rounded-lg border border-white/10 bg-[#0b0d13] px-3 text-xs text-gray-100"
                        >
                          <option value="openai">OpenAI</option>
                          <option value="openai-compatible">OpenAI-compatible</option>
                          <option value="gemini">Google Gemini</option>
                          <option value="anthropic">Anthropic Claude</option>
                        </select>
                      </label>
                      <label className="space-y-1 text-[10px] text-gray-400">
                        Model ID
                        <input
                          value={providerForm.model}
                          onChange={(event) => setProviderForm((current) => ({ ...current, model: event.target.value }))}
                          maxLength={200}
                          autoComplete="off"
                          placeholder="Например, gpt-4.1-mini"
                          className="min-h-10 w-full rounded-lg border border-white/10 bg-[#0b0d13] px-3 text-xs text-gray-100 placeholder:text-gray-600"
                        />
                      </label>
                      {providerForm.provider === "openai-compatible" && (
                        <label className="space-y-1 text-[10px] text-gray-400 sm:col-span-2">
                          HTTPS API Base URL
                          <input
                            value={providerForm.baseUrl}
                            onChange={(event) => setProviderForm((current) => ({ ...current, baseUrl: event.target.value }))}
                            maxLength={2048}
                            autoComplete="url"
                            placeholder="https://api.example.com/v1"
                            className="min-h-10 w-full rounded-lg border border-white/10 bg-[#0b0d13] px-3 text-xs text-gray-100 placeholder:text-gray-600"
                          />
                          <span className="block text-[9px] text-gray-600">Сервер принимает только HTTPS-хосты из своего allowlist.</span>
                        </label>
                      )}
                      <label className="space-y-1 text-[10px] text-gray-400 sm:col-span-2">
                        API key
                        <div className="flex gap-1">
                          <input
                            type={showProviderKey ? "text" : "password"}
                            value={providerForm.apiKey}
                            onChange={(event) => setProviderForm((current) => ({ ...current, apiKey: event.target.value }))}
                            maxLength={4096}
                            autoComplete="new-password"
                            spellCheck={false}
                            placeholder={serverProvider?.configured ? "Ключ скрыт. Введите новый только для замены." : "Вставьте ключ провайдера"}
                            className="min-h-10 min-w-0 flex-1 rounded-lg border border-white/10 bg-[#0b0d13] px-3 text-xs text-gray-100 placeholder:text-gray-600"
                          />
                          <button
                            type="button"
                            onClick={() => setShowProviderKey((value) => !value)}
                            className="flex min-h-10 w-10 items-center justify-center rounded-lg border border-white/10 text-gray-400 hover:bg-white/5"
                            aria-label={showProviderKey ? "Скрыть API key" : "Показать API key"}
                          >
                            {showProviderKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                          </button>
                        </div>
                      </label>
                      <label className="flex min-h-10 items-center gap-2 rounded-lg border border-white/[0.07] px-3 text-[10px] text-gray-300">
                        <input
                          type="checkbox"
                          checked={providerForm.vision}
                          onChange={(event) => setProviderForm((current) => ({ ...current, vision: event.target.checked }))}
                          className="accent-cyan-400"
                        />
                        Разрешить Vision capability
                      </label>
                      <label className="space-y-1 text-[10px] text-gray-400">
                        Timeout (ms)
                        <input
                          type="number"
                          min={1000}
                          max={180000}
                          step={1000}
                          value={providerForm.timeoutMs}
                          onChange={(event) => setProviderForm((current) => ({ ...current, timeoutMs: Number(event.target.value) }))}
                          className="min-h-10 w-full rounded-lg border border-white/10 bg-[#0b0d13] px-3 text-xs text-gray-100"
                        />
                      </label>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={providerSaving || !state.available || !providerForm.apiKey.trim() || !providerForm.model.trim()}
                        onClick={() => void saveGenerationProvider()}
                        className="flex min-h-10 flex-1 items-center justify-center gap-2 rounded-lg border border-cyan-400/25 bg-cyan-400/[0.08] px-3 text-[10px] font-bold text-cyan-100 hover:bg-cyan-400/[0.14] disabled:opacity-40"
                      >
                        {providerSaving ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
                        Сохранить ключ на сервере
                      </button>
                      <button
                        type="button"
                        disabled={providerChecking || !serverProvider?.configured}
                        onClick={() => void checkGenerationProvider()}
                        className="min-h-10 rounded-lg border border-white/10 px-3 text-[10px] font-semibold text-gray-300 hover:bg-white/5 disabled:opacity-40"
                      >
                        {providerChecking ? "Проверка…" : "Проверить"}
                      </button>
                      <button
                        type="button"
                        disabled={providerSaving || !serverProvider?.configured}
                        onClick={() => void removeGenerationProvider()}
                        className="flex min-h-10 items-center gap-1.5 rounded-lg border border-red-400/20 px-3 text-[10px] font-semibold text-red-200 hover:bg-red-400/[0.06] disabled:opacity-40"
                      >
                        <Trash2 className="h-3.5 w-3.5" /> Удалить
                      </button>
                    </div>
                    <div className="text-[9px] leading-relaxed text-gray-500">
                      Статус: {serverProvider?.health.state ?? "не проверен"}
                      {serverProvider?.health.checkedAt ? ` · ${dateLabel(serverProvider.health.checkedAt)}` : ""}
                      {serverProvider?.health.lastSafeErrorCode ? ` · ${serverProvider.health.lastSafeErrorCode}` : ""}
                      . Проверка отправляет отдельный небольшой запрос, который может тарифицироваться. Она проверяет JSON/API доступность, но не гарантирует реальную поддержку изображений.
                    </div>
                    {providerForm.vision && (
                      <p className="text-[9px] leading-relaxed text-amber-200/70">
                        Vision — явная capability-настройка оператора. Факт включения не подтверждает, что выбранная модель принимает изображения.
                      </p>
                    )}
                  </section>

                  <section className="space-y-3 rounded-xl border border-white/[0.08] p-3">
                    <div className="flex items-center gap-2">
                      <Wallet className="h-4 w-4 text-emerald-300" />
                      <h3 className="text-xs font-bold">Месячный AI-бюджет</h3>
                      <span className="ml-auto text-[9px] text-gray-500">USD · UTC</span>
                    </div>
                    {serverBudget && (
                      <>
                        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                          {[
                            ["Лимит", serverBudget.monthlyLimitUsd === null ? "не задан" : `${serverBudget.monthlyLimitUsd}`],
                            ["Потрачено", `${serverBudget.spentUsd}`],
                            ["Резерв", `${serverBudget.reservedUsd}`],
                            ["Остаток", serverBudget.remainingUsd === null ? "—" : `${serverBudget.remainingUsd}`],
                          ].map(([label, value]) => (
                            <div key={label} className="rounded-lg border border-white/[0.07] bg-white/[0.025] p-2">
                              <div className="text-[9px] uppercase tracking-wide text-gray-500">{label}</div>
                              <div className="mt-1 truncate text-xs font-bold text-gray-200">{value}</div>
                            </div>
                          ))}
                        </div>
                        <label className="block space-y-1 text-[10px] text-gray-400">
                          Месячный лимит, USD
                          <input
                            inputMode="decimal"
                            value={budgetDraft}
                            onChange={(event) => setBudgetDraft(event.target.value)}
                            maxLength={12}
                            placeholder="Например, 25.00"
                            className="min-h-10 w-full rounded-lg border border-white/10 bg-[#0b0d13] px-3 text-xs text-gray-100 placeholder:text-gray-600"
                          />
                        </label>
                        <button
                          type="button"
                          disabled={budgetSaving || !state.available || !budgetDraft.trim()}
                          onClick={() => void saveMonthlyBudget()}
                          className="flex min-h-10 w-full items-center justify-center gap-2 rounded-lg border border-emerald-400/20 bg-emerald-400/[0.06] px-3 text-[10px] font-bold text-emerald-100 hover:bg-emerald-400/[0.1] disabled:opacity-40"
                        >
                          {budgetSaving ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
                          Сохранить месячный лимит
                        </button>
                        <div className="flex flex-wrap gap-x-3 text-[9px] text-gray-500">
                          <span>Provider: {serverBudget.providerConfigured ? "настроен" : "не настроен"}</span>
                          <span>Rate card: {serverBudget.rateCardAvailable ? "найдена" : "не найдена"}</span>
                        </div>
                        {!serverBudget.configured && (
                          <p className="text-[9px] text-amber-200/80">Лимит не задан. Платная Forge-операция будет заблокирована до настройки месячного бюджета.</p>
                        )}
                        {!serverBudget.rateCardAvailable && (
                          <p className="text-[9px] text-amber-200/80">Для выбранной модели нет активной rate card. Не запускайте платные операции, пока оператор сервера не добавит точные тарифы модели.</p>
                        )}
                      </>
                    )}
                  </section>

                  <section className="space-y-3 rounded-xl border border-amber-400/15 bg-amber-400/[0.035] p-3">
                    <div className="flex items-center gap-2 text-amber-200">
                      <ShieldAlert className="h-4 w-4" />
                      <h3 className="text-xs font-bold">AI-обработка входящего чата</h3>
                      <span className={cn("ml-auto rounded-full border px-2 py-0.5 text-[9px]",
                        state.automation.enabled
                          ? "border-emerald-300/20 text-emerald-200"
                          : "border-amber-300/20 text-amber-200")}>
                        {state.automation.enabled ? "базовые gates пройдены" : "заблокирована"}
                      </span>
                    </div>
                    <button type="button" disabled={saving || !state.available}
                      onClick={() => void updateAiEnabled(!state.settings.aiEnabled)}
                      aria-pressed={state.settings.aiEnabled}
                      className={cn("flex min-h-11 w-full items-center justify-between rounded-lg border px-3 text-left text-[11px] font-bold disabled:opacity-40",
                        state.settings.aiEnabled
                          ? "border-cyan-400/30 bg-cyan-400/10 text-cyan-100"
                          : "border-white/10 text-gray-300 hover:bg-white/5")}>
                      <span>Разрешить AI для этого канала</span>
                      <span>{state.settings.aiEnabled ? "ВКЛЮЧЕНО" : "выключено"}</span>
                    </button>
                    <p className="text-[10px] leading-relaxed text-amber-100/70">
                      {state.automation.reason === "global_kill_switch"
                        ? "Глобальный AI_APPLICATION_ENABLED выключен в конфигурации Runtime. Локальный opt-in сохранён, но вызовов модели и ответов не будет."
                        : state.automation.reason === "channel_ai_disabled"
                          ? "Сначала явно разреши AI-обработку для этого канала. По умолчанию она выключена."
                          : state.automation.reason === "global_stop"
                            ? "Глобальный STOP блокирует AI-ответы. Сними STOP в управлении участием, чтобы продолжить."
                            : state.automation.reason === "runtime_not_running"
                              ? "Runtime ещё запускается или находится в состоянии ошибки."
                              : state.automation.reason === "chat_not_connected"
                                ? "Ожидается подключение Twitch-чата."
                              : state.automation.reason === "session_not_active"
                                ? "Серверная сессия не активна."
                                : state.automation.reason === "bot_authorization_unavailable"
                                  ? "Учётная запись бота требует повторной авторизации."
                                  : state.automation.enabled
                                    ? "Базовые условия канала и Twitch-сессии выполнены. Готовность моделей, бюджета и media policy показана ниже отдельно."
                                    : "Автоматическая обработка пока заблокирована."}
                    </p>
                    <div className="space-y-2 rounded-lg border border-white/[0.07] bg-black/20 p-3 text-[10px]">
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-gray-500">Режим Runtime</span>
                        <span className={cn("font-bold", deployment?.applicationMode === "active" ? "text-amber-200" : "text-cyan-200")}>
                          {runtimeModeLabel}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-gray-500">Локальная decision-модель</span>
                        <span className={decisionModelReady ? "text-emerald-300" : "text-amber-200"}>
                          {decisionRuntimeLabel}{decisionRuntime?.lastSafeErrorCode ? " · " + decisionRuntime.lastSafeErrorCode : ""}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-gray-500">Платный генератор</span>
                        <span className={paidGeneratorReady ? "text-emerald-300" : "text-amber-200"}>{generatorLabel}</span>
                      </div>
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-gray-500">Тариф и месячный лимит</span>
                        <span className={costGuardReady ? "text-emerald-300" : "text-amber-200"}>
                          {costGuardReady ? "настроены" : "не готовы"}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-gray-500">Политика изображения</span>
                        <span className={mediaPolicyReady ? "text-emerald-300 text-right" : "text-amber-200 text-right"}>{mediaPolicyLabel}</span>
                      </div>
                      <div className="flex items-center justify-between gap-3 border-t border-white/[0.07] pt-2">
                        <span className="font-semibold text-gray-300">Контур платного ответа</span>
                        <span className={replyPipelineReady ? "font-bold text-emerald-300" : "font-bold text-amber-200"}>
                          {replyPipelineReady ? "конфигурация готова" : "не готов"}
                        </span>
                      </div>
                      <p className="leading-relaxed text-gray-500">
                        Проверка локальной модели не тарифицируется. Проверка платного генератора выполняется отдельно кнопкой «Проверить» и может тарифицироваться.
                        Shadow также вызывает платную генерацию при положительном решении, расходуя настроенный бюджет, но никогда не отправляет сообщение.
                      </p>
                      <p className="leading-relaxed text-gray-500">
                        {deployment?.applicationMode === "active"
                          ? "В Runtime настроен active: разрешённые ответы могут автоматически уходить в Twitch. Сам Dashboard этот режим не включает."
                          : "Для реальной отправки необходим отдельный переход Runtime в active после shadow-проверки и явного разрешения оператора."}
                      </p>
                    </div>
                  </section>

                  <section className="grid grid-cols-2 gap-2 rounded-xl border border-white/[0.08] p-3">
                    <div className="space-y-1">
                      <p className="text-[9px] uppercase tracking-wide text-gray-500">Оценки · 24 часа</p>
                      <p className="text-sm font-bold text-gray-100">{countLabel(state.usageSummary.evaluations)}</p>
                    </div>
                    <div className="space-y-1">
                      <p className="text-[9px] uppercase tracking-wide text-gray-500">Shadow · могли бы ответить</p>
                      <p className="text-sm font-bold text-cyan-200">{countLabel(state.usageSummary.shadowWouldSend)}</p>
                    </div>
                    <div className="space-y-1">
                      <p className="text-[9px] uppercase tracking-wide text-gray-500">Input / output tokens</p>
                      <p className="text-xs font-semibold text-gray-200">
                        {countLabel(state.usageSummary.inputTokens)} / {countLabel(state.usageSummary.outputTokens)}
                      </p>
                    </div>
                    <div className="space-y-1">
                      <p className="text-[9px] uppercase tracking-wide text-gray-500">Отправлено · dropped · unknown</p>
                      <p className="text-xs font-semibold text-gray-200">
                        {countLabel(state.usageSummary.sent)} / {countLabel(state.usageSummary.dropped)} / {countLabel(state.usageSummary.unknown)}
                      </p>
                    </div>
                    <div className="col-span-2 text-[9px] text-gray-600">
                      Всего tokens: {countLabel(state.usageSummary.totalTokens)} · подавлено решений: {countLabel(state.usageSummary.suppressed)}. Стоимость не рассчитывается без подтверждённых тарифов модели.
                    </div>
                  </section>

                  <section className="overflow-hidden rounded-xl border border-white/[0.08]">
                    <button type="button" onClick={() => setExpandedLog((value) => !value)}
                      className="flex min-h-11 w-full items-center gap-2 px-3 text-left hover:bg-white/[0.025]">
                      <Clock3 className="h-4 w-4 text-gray-400" />
                      <span className="text-xs font-bold">Журнал решений и доставок</span>
                      <span className="ml-auto text-[9px] text-gray-500">{state.decisions.length} / {state.sendIntents.length}</span>
                      {expandedLog ? <ChevronUp className="h-4 w-4 text-gray-500" /> : <ChevronDown className="h-4 w-4 text-gray-500" />}
                    </button>
                    {expandedLog && (
                      <div className="divide-y divide-white/[0.06] border-t border-white/[0.06]">
                        {state.decisions.length === 0 && state.sendIntents.length === 0 && (
                          <p className="p-3 text-[10px] text-gray-500">В этой сессии пока нет записей. При выключенной AI-автоматизации события не оцениваются.</p>
                        )}
                        {state.decisions.map((decision) => (
                          <div key={decision.id} className="space-y-1 px-3 py-2.5">
                            <div className="flex items-center gap-2 text-[10px]">
                              <span className="font-semibold text-gray-200">{decisionLabel(decision.action)}</span>
                              <span className="ml-auto text-gray-500">{statusLabel(decision.status)}</span>
                            </div>
                            <div className="flex flex-wrap gap-x-3 text-[9px] text-gray-500">
                              <span>{reasonLabel(decision.reasonCode)}</span>
                              {decision.confidence !== null && <span>confidence {(decision.confidence * 100).toFixed(0)}%</span>}
                              {decision.providerName && <span>{decision.providerName}{decision.model ? ` · ${decision.model}` : ""}</span>}
                              {decision.usage && <span>tokens {countLabel(decision.usage.totalTokens)}</span>}
                              {decision.reasonCode === "shadow_mode" && decision.wouldSend && <span className="text-cyan-300">would send · not sent</span>}
                              <span>{dateLabel(decision.createdAt)}</span>
                            </div>
                          </div>
                        ))}
                        {state.sendIntents.map((intent) => (
                          <div key={intent.id} className="flex items-center gap-2 px-3 py-2.5 text-[10px]">
                            <span className="min-w-0 flex-1 truncate text-gray-300">Intent · {intent.id.slice(0, 8)}</span>
                            <span className="text-gray-400">{statusLabel(intent.status)}</span>
                            <span className="text-gray-600">{dateLabel(intent.sentAt ?? intent.createdAt)}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>
                </>
              )}

              {!state && !loading && !error && (
                <p className="rounded-lg border border-white/[0.07] p-4 text-xs text-gray-400">
                  Нет серверного канала. Сначала подключи Twitch и запусти серверную сессию чата.
                </p>
              )}
            </div>
            <footer className="flex items-center justify-between border-t border-white/[0.07] px-4 py-2.5 text-[9px] text-gray-600">
              <span>Owner-scoped API · HttpOnly session</span>
              <span>Stage 6.6</span>
            </footer>
          </section>
        </div>
      )}
    </>
  );
}
