import { AIProviderGateway, type AIProviderConfiguration, type AIProviderImage } from './providerGateway.js';
import type { AIOperationExecutor } from './aiOperationWorker.js';
import type { PostgresGenerationProviderRepository, GenerationProviderName } from './generationProviderRepository.js';
import type { PostgresAIOperationCostBudgetRepository } from './aiOperationCostBudgetRepository.js';
import { ManualForgeContextAssembler } from './manualForgeContextAssembler.js';
import {
  buildManualForgePrompt,
  ManualForgePromptError,
  parseManualForgeCandidates,
} from './manualForgePrompt.js';

export type ManualForgeExecutorErrorCode =
  | 'generation_provider_not_configured' | 'generation_provider_unavailable'
  | 'provider_rate_card_missing' | 'monthly_budget_not_configured'
  | 'monthly_budget_exceeded' | 'operation_context_unavailable'
  | 'operation_context_mode_unsupported' | 'provider_call_gate_rejected'
  | 'provider_response_invalid' | 'cost_accounting_failed'
  | 'vision_disabled' | 'live_stream_unavailable' | 'live_media_unavailable' | 'frame_unavailable';

export class ManualForgeExecutorError extends Error {
  override readonly name = 'ManualForgeExecutorError';
  constructor(readonly code: ManualForgeExecutorErrorCode) {
    super('Manual Forge execution failed: ' + code);
  }
}
export interface ManualForgeMediaProvider {
  getSnapshot(): { state: string; streamId: string | null };
  getTranscript(streamId: string, signal?: AbortSignal): Promise<Array<{
    text: string; startedAt: string; endedAt: string;
  }>>;
  captureFrame(streamId: string, signal?: AbortSignal): Promise<AIProviderImage | null>;
}

export interface ManualForgeExecutorOptions {
  contextAssembler: Pick<ManualForgeContextAssembler, 'assemble'>;
  generationProviderRepository: Pick<PostgresGenerationProviderRepository, 'loadForOwner'>;
  costBudgetRepository: Pick<PostgresAIOperationCostBudgetRepository,
    'canExecuteForSession' | 'reserveForClaim' | 'releaseBeforeProviderCall' | 'settleAfterProviderCall' | 'markIndeterminate'>;
  mediaProvider?: ManualForgeMediaProvider | null;
  visionEnabled?: boolean;
  createGateway?: (configuration: AIProviderConfiguration) => Pick<AIProviderGateway, 'generate'>;
  maxOutputTokens?: number;
}

function safeExecutionError(error: unknown): ManualForgeExecutorError {
  if (error instanceof ManualForgeExecutorError) return error;
  if (error instanceof ManualForgePromptError) {
    return new ManualForgeExecutorError(
      error.code === 'live_frame_required' ? 'live_stream_unavailable' : 'provider_response_invalid',
    );
  }
  if (error instanceof Error && 'code' in error) {
    const code = String((error as { code: unknown }).code);
    if (code === 'unsupported_context_mode') return new ManualForgeExecutorError('operation_context_mode_unsupported');
    if (code === 'generation_provider_not_configured') return new ManualForgeExecutorError('generation_provider_not_configured');
    if (code === 'monthly_budget_not_configured') return new ManualForgeExecutorError('monthly_budget_not_configured');
    if (code === 'monthly_budget_exceeded') return new ManualForgeExecutorError('monthly_budget_exceeded');
    if (code === 'model_rate_card_missing') return new ManualForgeExecutorError('provider_rate_card_missing');
    if (code === 'database_unavailable') return new ManualForgeExecutorError('cost_accounting_failed');
    if (code === 'frame_unavailable' || code === 'frame_too_large' || code === 'invalid_worker_response') {
      return new ManualForgeExecutorError('frame_unavailable');
    }
    if (['worker_unavailable', 'worker_rejected', 'worker_timeout'].includes(code)) {
      return new ManualForgeExecutorError('live_media_unavailable');
    }
  }
  return new ManualForgeExecutorError('generation_provider_unavailable');
}

export function createManualForgeExecutor(options: ManualForgeExecutorOptions): AIOperationExecutor {
  const maxOutputTokens = options.maxOutputTokens ?? 1_024;
  const imageInputTokenReserve = 16_384;
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 128 || maxOutputTokens > 8_192) {
    throw new TypeError('Manual Forge max output token limit is invalid.');
  }
  const createGateway = options.createGateway ?? ((configuration) => new AIProviderGateway(configuration));

  return {
    canExecute: (session) => options.costBudgetRepository.canExecuteForSession(session),
    async execute({ claim, signal, beginProviderCall }) {
      let reservation: Awaited<ReturnType<ManualForgeExecutorOptions['costBudgetRepository']['reserveForClaim']>> | null = null;
      let providerCallStarted = false;
      let image: AIProviderImage | undefined;
      try {
        if (signal.aborted) throw new ManualForgeExecutorError('provider_call_gate_rejected');
        const context = await options.contextAssembler.assemble({
          ownerId: claim.ownerId,
          channelId: claim.channelId,
          sessionId: claim.channelSessionId,
          generation: claim.sessionGeneration,
          leaseOwner: claim.runtimeSession.leaseOwner,
        });
        const provider = await options.generationProviderRepository.loadForOwner(claim.ownerId);
        if (!provider) throw new ManualForgeExecutorError('generation_provider_not_configured');

        const liveStream = claim.input.contextMode === 'live_stream';
        let streamId: string | null = null;
        let transcriptSegments: Array<{ text: string; startedAt: string; endedAt: string }> = [];
        if (liveStream) {
          if (!options.visionEnabled || !provider.visionEnabled) {
            throw new ManualForgeExecutorError('vision_disabled');
          }
          if (!options.mediaProvider) {
            throw new ManualForgeExecutorError('live_media_unavailable');
          }
          const metadata = context.streamMetadata;
          if (metadata.availability !== 'live' || !metadata.streamId ||
              metadata.ageMs === null || metadata.ageMs < -30_000 || metadata.ageMs > 180_000) {
            throw new ManualForgeExecutorError('live_stream_unavailable');
          }
          streamId = metadata.streamId;
          const mediaState = options.mediaProvider.getSnapshot();
          if (mediaState.state !== 'active' || mediaState.streamId !== streamId) {
            throw new ManualForgeExecutorError('live_media_unavailable');
          }
          const transcript = await options.mediaProvider.getTranscript(streamId, signal);
          const nowMs = Date.now();
          transcriptSegments = transcript.filter((segment) => {
            const endedAt = Date.parse(segment.endedAt);
            return Number.isFinite(endedAt) && endedAt >= nowMs - 180_000 && endedAt <= nowMs + 30_000;
          });
        }

        const configuredProvider = provider.configuration.provider;
        if (!['openai', 'openai-compatible', 'gemini', 'anthropic'].includes(configuredProvider)) {
          throw new ManualForgeExecutorError('generation_provider_unavailable');
        }
        const prompt = buildManualForgePrompt({
          operationType: claim.operationType,
          operation: claim.input,
          context,
          ...(liveStream ? { hasImage: true, transcriptSegments } : {}),
        });
        const inputTokenCeiling =
          Buffer.byteLength(prompt.system, 'utf8') +
          Buffer.byteLength(prompt.user, 'utf8') +
          (liveStream ? imageInputTokenReserve : 0);
        reservation = await options.costBudgetRepository.reserveForClaim(claim, {
          provider: configuredProvider as GenerationProviderName,
          model: provider.configuration.model,
          inputTokenCeiling,
          outputTokenCeiling: maxOutputTokens,
        });

        // A live image is captured only after the cost reservation succeeds.
        // It remains an in-memory request-scoped value and is never persisted.
        if (liveStream && streamId) {
          if (signal.aborted) throw new ManualForgeExecutorError('provider_call_gate_rejected');
          image = (await options.mediaProvider!.captureFrame(streamId, signal)) ?? undefined;
          if (!image) throw new ManualForgeExecutorError('frame_unavailable');
        }

        if (signal.aborted || !await beginProviderCall()) {
          await options.costBudgetRepository.releaseBeforeProviderCall(reservation);
          reservation = null;
          throw new ManualForgeExecutorError('provider_call_gate_rejected');
        }
        providerCallStarted = true;
        const gateway = createGateway(provider.configuration);
        const response = await gateway.generate({
          system: prompt.system,
          messages: [{ role: 'user', content: prompt.user }],
          responseFormat: 'json',
          temperature: 0.7,
          maxOutputTokens,
          ...(image ? { image } : {}),
        }, signal);

        if (!['openai', 'openai-compatible', 'gemini', 'anthropic'].includes(response.provider)) {
          throw new ManualForgeExecutorError('generation_provider_unavailable');
        }
        const settled = await options.costBudgetRepository.settleAfterProviderCall(
          reservation,
          response.usage
            ? { inputTokens: response.usage.inputTokens, outputTokens: response.usage.outputTokens }
            : null,
        );
        if (!settled) throw new ManualForgeExecutorError('cost_accounting_failed');
        reservation = null;

        const candidates = parseManualForgeCandidates(response.json ?? response.text, prompt.expectedCandidateCount);
        return {
          result: { candidates },
          providerName: response.provider as GenerationProviderName,
          modelName: response.model,
          usage: response.usage
            ? { inputTokens: response.usage.inputTokens, outputTokens: response.usage.outputTokens }
            : null,
        };
      } catch (error) {
        if (reservation) {
          try {
            if (providerCallStarted) await options.costBudgetRepository.markIndeterminate(reservation);
            else await options.costBudgetRepository.releaseBeforeProviderCall(reservation);
          } catch {
            // Keep the reservation counted as reserved until an operator reconciles it.
          }
        }
        throw safeExecutionError(error);
      } finally {
        // Drop the only long-lived reference to the one-shot frame immediately
        // after the provider request or failure path completes.
        image = undefined;
      }
    },
  };
}
