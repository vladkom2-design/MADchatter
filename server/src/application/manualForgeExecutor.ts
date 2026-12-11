import { AIProviderGateway, type AIProviderConfiguration } from './providerGateway.js';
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
  | 'provider_response_invalid' | 'cost_accounting_failed';

export class ManualForgeExecutorError extends Error {
  override readonly name = 'ManualForgeExecutorError';
  constructor(readonly code: ManualForgeExecutorErrorCode) {
    super('Manual Forge execution failed: ' + code);
  }
}
export interface ManualForgeExecutorOptions {
  contextAssembler: Pick<ManualForgeContextAssembler, 'assemble'>;
  generationProviderRepository: Pick<PostgresGenerationProviderRepository, 'loadForOwner'>;
  costBudgetRepository: Pick<PostgresAIOperationCostBudgetRepository,
    'canExecuteForSession' | 'reserveForClaim' | 'releaseBeforeProviderCall' | 'settleAfterProviderCall' | 'markIndeterminate'>;
  createGateway?: (configuration: AIProviderConfiguration) => Pick<AIProviderGateway, 'generate'>;
  maxOutputTokens?: number;
}

function safeExecutionError(error: unknown): ManualForgeExecutorError {
  if (error instanceof ManualForgeExecutorError) return error;
  if (error instanceof ManualForgePromptError) return new ManualForgeExecutorError('provider_response_invalid');
  if (error instanceof Error && 'code' in error) {
    const code = String((error as { code: unknown }).code);
    if (code === 'unsupported_context_mode') return new ManualForgeExecutorError('operation_context_mode_unsupported');
    if (code === 'generation_provider_not_configured') return new ManualForgeExecutorError('generation_provider_not_configured');
    if (code === 'monthly_budget_not_configured') return new ManualForgeExecutorError('monthly_budget_not_configured');
    if (code === 'monthly_budget_exceeded') return new ManualForgeExecutorError('monthly_budget_exceeded');
    if (code === 'model_rate_card_missing') return new ManualForgeExecutorError('provider_rate_card_missing');
    if (code === 'database_unavailable') return new ManualForgeExecutorError('cost_accounting_failed');
  }
  return new ManualForgeExecutorError('generation_provider_unavailable');
}

export function createManualForgeExecutor(options: ManualForgeExecutorOptions): AIOperationExecutor {
  const maxOutputTokens = options.maxOutputTokens ?? 1_024;
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 128 || maxOutputTokens > 8_192) {
    throw new TypeError('Manual Forge max output token limit is invalid.');
  }
  const createGateway = options.createGateway ?? ((configuration) => new AIProviderGateway(configuration));

  return {
    canExecute: (session) => options.costBudgetRepository.canExecuteForSession(session),
    async execute({ claim, signal, beginProviderCall }) {
      let reservation: Awaited<ReturnType<ManualForgeExecutorOptions['costBudgetRepository']['reserveForClaim']>> | null = null;
      let providerCallStarted = false;
      try {
        if (signal.aborted) throw new ManualForgeExecutorError('provider_call_gate_rejected');
        const context = await options.contextAssembler.assemble({
          ownerId: claim.ownerId,
          channelId: claim.channelId,
          sessionId: claim.channelSessionId,
          generation: claim.sessionGeneration,
          leaseOwner: claim.runtimeSession.leaseOwner,
        });
        const prompt = buildManualForgePrompt({
          operationType: claim.operationType,
          operation: claim.input,
          context,
        });
        const provider = await options.generationProviderRepository.loadForOwner(claim.ownerId);
        if (!provider) throw new ManualForgeExecutorError('generation_provider_not_configured');

        const configuredProvider = provider.configuration.provider;
        if (!['openai', 'openai-compatible', 'gemini', 'anthropic'].includes(configuredProvider)) {
          throw new ManualForgeExecutorError('generation_provider_unavailable');
        }
        const inputTokenCeiling =
          Buffer.byteLength(prompt.system, 'utf8') +
          Buffer.byteLength(prompt.user, 'utf8');
        reservation = await options.costBudgetRepository.reserveForClaim(claim, {
          provider: configuredProvider as GenerationProviderName,
          model: provider.configuration.model,
          inputTokenCeiling,
          outputTokenCeiling: maxOutputTokens,
        });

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
      }
    },
  };
}
