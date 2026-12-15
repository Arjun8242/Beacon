import express from 'express';
import jwt from 'jsonwebtoken';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import dashboardRouter from '../../apps/api/src/routes/dashboard';

const { findMany } = vi.hoisted(() => ({
  findMany: vi.fn().mockResolvedValue([{ payload: 'another tenant’s failed job' }]),
}));
vi.mock('database', () => ({ prisma: { failedJob: { findMany } } }));
vi.mock('../../apps/api/src/config/env', () => ({ env: { JWT_SECRET: 'test-secret' } }));

const app = express();
app.use('/api/v1/dashboard', dashboardRouter);
let server: ReturnType<typeof app.listen>;

beforeAll(async () => {
  await new Promise<void>(resolve => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
});

afterAll(() => new Promise<void>((resolve, reject) => {
  server.close(err => err ? reject(err) : resolve());
}));

it.each(['', '?jobType=MONITOR_CHECK'])('disables the failed-jobs listing%s', async query => {
  const { port } = server.address() as AddressInfo;
  const token = jwt.sign({ userId: 'user-a' }, 'test-secret');
  const response = await fetch(`http://127.0.0.1:${port}/api/v1/dashboard/failed-jobs${query}`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  expect(response.status).toBe(404);
  expect(findMany).not.toHaveBeenCalled();
});
