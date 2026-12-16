import { beforeEach, expect, it, vi } from 'vitest';
import type { Prisma } from 'database';
import { CheckStatus } from 'shared';
import { detectIncident } from '../../apps/worker/src/processor/incidentDetect';

const incident = { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() };
const tx = { incident } as unknown as Prisma.TransactionClient;
const params = { monitorId: 'monitor', checkStatus: CheckStatus.DOWN, failureReason: null, failureCount: 3 };
const open = { id: 'incident', monitorId: 'monitor', startedAt: new Date('2026-12-17T00:00:00Z'),
  monitor: { name: 'Service', url: 'https://example.test' } };

beforeEach(() => vi.resetAllMocks());

it.each([1, 2])('does not open an incident after %i failures', async failureCount => {
  expect(await detectIncident(tx, { ...params, failureCount })).toBeNull();
  expect(incident.create).not.toHaveBeenCalled();
});

it('opens an incident and returns its notification intent at the threshold', async () => {
  incident.findFirst.mockResolvedValue(null);
  incident.create.mockResolvedValue(open);
  expect(await detectIncident(tx, params)).toEqual({
    incidentId: 'incident', monitorId: 'monitor', monitorName: 'Service', url: 'https://example.test',
    eventType: 'OPEN', startedAt: open.startedAt,
  });
});

it('does not open or notify again while an incident exists', async () => {
  incident.findFirst.mockResolvedValue(open);
  expect(await detectIncident(tx, params)).toBeNull();
  expect(incident.create).not.toHaveBeenCalled();
});

it('does nothing on recovery without an open incident', async () => {
  incident.findFirst.mockResolvedValue(null);
  expect(await detectIncident(tx, { ...params, checkStatus: CheckStatus.UP, failureCount: 0 })).toBeNull();
  expect(incident.update).not.toHaveBeenCalled();
});

it('resolves the incident and returns its recovery notification intent', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-17T00:01:00Z'));
  try {
    incident.findFirst.mockResolvedValue(open);
    expect(await detectIncident(tx, { ...params, checkStatus: CheckStatus.UP, failureCount: 0 })).toEqual({
      incidentId: 'incident', monitorId: 'monitor', monitorName: 'Service', url: 'https://example.test',
      eventType: 'RESOLVED', startedAt: open.startedAt, resolvedAt: new Date(),
    });
    expect(incident.update).toHaveBeenCalledWith({ where: { id: 'incident' },
      data: { resolvedAt: new Date(), durationSeconds: 60 } });
  } finally { vi.useRealTimers(); }
});
