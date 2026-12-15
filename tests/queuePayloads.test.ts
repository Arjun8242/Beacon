import { expect, it } from 'vitest';
import { MonitorCheckJobSchema, AlertNotificationJobSchema } from 'shared';

it.each([null, {}, { monitorId: 1, url: 'https://example.com' }, { monitorId: 'm', url: 'file:///secret' }])('rejects malformed monitor payloads', data => {
  expect(MonitorCheckJobSchema.safeParse(data).success).toBe(false);
});

it('accepts existing payloads before and after JSON serialization', () => {
  const data = { incidentId: 'i', monitorId: 'm', monitorName: 'site', url: 'https://example.com', eventType: 'OPEN', startedAt: new Date() };
  expect(AlertNotificationJobSchema.safeParse(data).success).toBe(true);
  expect(AlertNotificationJobSchema.safeParse(JSON.parse(JSON.stringify(data))).success).toBe(true);
  expect(MonitorCheckJobSchema.safeParse({ monitorId: 'm', url: data.url }).success).toBe(true);
  expect(MonitorCheckJobSchema.safeParse({ checkId: 'not-a-uuid', monitorId: 'm', url: data.url }).success).toBe(false);
});

it.each([{ eventType: 'INVALID' }, { startedAt: 'yesterday' }, { resolvedAt: 123 }, { monitorId: '' }])('rejects malformed alert fields', fields => {
  expect(AlertNotificationJobSchema.safeParse({
    incidentId: 'i', monitorId: 'm', monitorName: 'site', url: 'https://example.com',
    eventType: 'OPEN', startedAt: new Date(), ...fields,
  }).success).toBe(false);
});
