const assert = require('node:assert/strict');
const { prisma } = require('database');
let published = [];
let queueUnavailable = false;
require.cache[require.resolve('queue')] = { exports: {
  addCheckJobsBulk: async rows => { published.push(...rows); },
  monitorQueue: { getJob: async () => {
    if (queueUnavailable) throw new Error('Redis unavailable');
    return undefined;
  } },
} };
const { drainStaleOutbox } = require('../apps/scheduler/dist/outboxDrainer');
const { reconcileChecks } = require('../apps/scheduler/dist/reconciliation');
const { startExecution, finishExecution } = require('../apps/worker/dist/processor/execution');

async function run() {
  const row = await prisma.pendingCheck.create({ data: { monitorId: 'isolated', url: 'https://example.test' } });
  await drainStaleOutbox();
  assert.equal(published[0].checkId, row.id);
  assert.ok((await prisma.pendingCheck.findUniqueOrThrow({ where: { id: row.id } })).publishedAt);
  await drainStaleOutbox();
  assert.equal(published.length, 1);
  await prisma.pendingCheck.update({ where: { id: row.id }, data: { reconcileAfter: new Date(0) } });
  queueUnavailable = true;
  await assert.rejects(reconcileChecks(), /Redis unavailable/);
  assert.equal((await prisma.pendingCheck.findUniqueOrThrow({ where: { id: row.id } })).outcome, null);
  queueUnavailable = false;
  await prisma.pendingCheck.update({ where: { id: row.id }, data: { reconcileAfter: new Date(0), leaseUntil: new Date(0) } });
  await Promise.all([reconcileChecks(), reconcileChecks()]);
  assert.equal((await prisma.pendingCheck.findUniqueOrThrow({ where: { id: row.id } })).outcome, 'MISSED');
  assert.equal(await startExecution(row.id), false);

  const completed = await prisma.pendingCheck.create({ data: { monitorId: 'isolated', url: 'https://example.test' } });
  assert.equal(await startExecution(completed.id), true);
  await finishExecution(completed.id, 'COMPLETED');
  await finishExecution(completed.id, 'FAILED');
  assert.equal((await prisma.pendingCheck.findUniqueOrThrow({ where: { id: completed.id } })).outcome, 'COMPLETED');
  assert.equal(await startExecution(completed.id), false);
  console.log('PASS durable publication, Redis outage, missing jobs, concurrent reconciliation and terminal-state protection');
}
run().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => prisma.$disconnect());
