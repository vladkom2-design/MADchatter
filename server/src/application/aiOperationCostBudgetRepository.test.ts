import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateMicrousdCost } from './aiOperationCostBudgetRepository.js';

test('cost calculation rounds up to the nearest micro-USD using independent token rates', () => {
  assert.equal(calculateMicrousdCost({
    inputTokens: 100,
    outputTokens: 10,
    inputRateMicrousdPerMillion: 1_000_000n,
    outputRateMicrousdPerMillion: 2_000_000n,
  }), 120n);
});
test('cost calculation rounds fractional micro-USD upward and accepts zero usage', () => {
  assert.equal(calculateMicrousdCost({
    inputTokens: 1,
    outputTokens: 0,
    inputRateMicrousdPerMillion: 1n,
    outputRateMicrousdPerMillion: 1n,
  }), 1n);
  assert.equal(calculateMicrousdCost({
    inputTokens: 0,
    outputTokens: 0,
    inputRateMicrousdPerMillion: 1n,
    outputRateMicrousdPerMillion: 1n,
  }), 0n);
});
test('cost calculation rejects unsafe token counts and negative rates', () => {
  assert.throws(() => calculateMicrousdCost({
    inputTokens: Number.MAX_SAFE_INTEGER + 1,
    outputTokens: 0,
    inputRateMicrousdPerMillion: 1n,
    outputRateMicrousdPerMillion: 1n,
  }));
  assert.throws(() => calculateMicrousdCost({
    inputTokens: 1,
    outputTokens: 0,
    inputRateMicrousdPerMillion: -1n,
    outputRateMicrousdPerMillion: 1n,
  }));
});
