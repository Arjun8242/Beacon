import { afterEach, expect, it, vi } from 'vitest';
import { CheckStatus, FailureReason } from 'shared';
import { runCheck } from '../../apps/worker/src/processor/checkRunner';
import { probeStatus } from '../../apps/worker/src/processor/probeStatus';

vi.mock('../../apps/worker/src/processor/probeStatus', () => ({ probeStatus: vi.fn() }));
vi.mock('../../apps/worker/src/config/env', () => ({ env: { DEFAULT_TIMEOUT: 1000 } }));
afterEach(() => vi.restoreAllMocks());

it('measures success and failure when the wall clock changes', async () => {
  vi.spyOn(Date, 'now').mockReturnValueOnce(10000).mockReturnValue(1000);
  vi.mocked(probeStatus).mockImplementation(async () => {
    await new Promise(resolve => setTimeout(resolve, 20));
    return 200;
  });
  const result = await runCheck('https://example.test');
  expect(result.checkStatus).toBe(CheckStatus.UP);
  expect(result.responseTime).toBeGreaterThanOrEqual(15);
  expect(result.responseTime).toBeLessThan(1000);
  vi.mocked(probeStatus).mockImplementation(async () => { throw Object.assign(new Error('timeout'), { name: 'AbortError' }); });
  const failed = await runCheck('https://example.test');
  expect(failed.checkStatus).toBe(CheckStatus.DOWN);
  expect(failed.failureReason).toBe(FailureReason.TIMEOUT);
  expect(failed.responseTime).toBeGreaterThanOrEqual(0);
});
