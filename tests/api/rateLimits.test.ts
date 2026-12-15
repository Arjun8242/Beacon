import express from 'express';
import jwt from 'jsonwebtoken';
import type { AddressInfo } from 'node:net';
import { beforeAll, afterAll, expect, it, vi } from 'vitest';
import { errorHandler } from '../../apps/api/src/errorHandler';
import auth from '../../apps/api/src/routes/auth';
import dashboard from '../../apps/api/src/routes/dashboard';
import metrics from '../../apps/api/src/routes/metrics';
import status from '../../apps/api/src/routes/status';

vi.mock('../../apps/api/src/config/env', () => ({
  env: { JWT_SECRET: 'test', AUTH_REQUESTS_PER_MINUTE: 1, READ_REQUESTS_PER_MINUTE: 1 },
}));
vi.mock('database', () => ({ prisma: {} }));
vi.mock('../../apps/api/src/dashboardService', () => ({ getDashboardSummary: () => ({}) }));
vi.mock('../../apps/api/src/statusService', () => ({ getBySlug: () => ({}) }));

const app = express();
app.use('/auth', auth);
app.use('/dashboard', dashboard);
app.use('/monitors/:id', metrics);
app.use('/status', status);
app.use(errorHandler);
let server: ReturnType<typeof app.listen>;
let base: string;

beforeAll(async () => {
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));

it('shares login and registration attempts across forwarded header changes', async () => {
  const post = (path: string, ip: string) => fetch(base + path, {
    method: 'POST', headers: { 'X-Forwarded-For': ip },
  });
  expect((await post('/auth/login', '192.0.2.1')).status).toBe(400);
  const blocked = await post('/auth/register', '192.0.2.2');
  expect(blocked.status).toBe(429);
  expect(Number(blocked.headers.get('Retry-After'))).toBeGreaterThan(0);
});

it('shares dashboard and metrics quota for one user while allowing another', async () => {
  const get = (path: string, userId: string) => fetch(base + path, {
    headers: { Authorization: 'Bearer ' + jwt.sign({ userId }, 'test') },
  });
  expect((await get('/dashboard', 'alice')).status).toBe(200);
  expect((await get('/monitors/1/stats', 'alice')).status).toBe(429);
  expect((await get('/dashboard', 'bob')).status).toBe(200);
});

it('shares public status quota across slugs', async () => {
  expect((await fetch(base + '/status/one')).status).toBe(200);
  expect((await fetch(base + '/status/two')).status).toBe(429);
});
