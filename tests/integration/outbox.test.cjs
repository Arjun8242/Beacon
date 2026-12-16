const assert = require('node:assert/strict');
const { before, after, beforeEach, afterEach, test } = require('node:test');
const { execFile, fork } = require('node:child_process');
const { promisify } = require('node:util');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const net = require('node:net');
const { setTimeout: delay } = require('node:timers/promises');

const execute = promisify(execFile);
const root = path.resolve(__dirname, '../..');
const suffix = randomUUID();
const postgresName = 'beacon-outbox-postgres-' + suffix;
const redisName = 'beacon-outbox-redis-' + suffix;
const password = randomUUID();
const containers = [];
const children = new Set();
let prisma, monitorQueue, alertQueue, redisConnection;

async function docker(...args) {
  const result = await execute('docker', args, { timeout: 60000 });
  return result.stdout.trim();
}

async function until(read, predicate, message) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const value = await read();
    if (predicate(value)) return value;
    await delay(25);
  }
  throw new Error(message);
}

function spawnDrainer() {
  const child = fork(path.join(__dirname, 'drainProcess.cjs'), [], {
    cwd: root, env: process.env, execArgv: [], stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  children.add(child);
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  let acknowledgement;
  let resolveReady, resolveResult, rejectReady, rejectResult;
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  const result = new Promise((resolve, reject) => { resolveResult = resolve; rejectResult = reject; });
  ready.catch(() => {});
  result.catch(() => {});
  child.on('message', message => {
    if (message.ready) resolveReady();
    if (message.error) {
      rejectReady(new Error(message.error));
      rejectResult(new Error(message.error));
    }
    if ('acknowledged' in message) acknowledgement = message.acknowledged;
  });
  child.on('error', error => { rejectReady(error); rejectResult(error); });
  child.on('exit', code => {
    children.delete(child);
    rejectReady(new Error('Drainer exited before becoming ready. ' + output));
    if (code === 0 && acknowledgement !== undefined) resolveResult({ acknowledged: acknowledgement, output });
    else rejectResult(new Error('Drainer exited before returning a result. ' + output));
  });
  return { ready, run() { child.send('drain'); return result; } };
}

async function drain() {
  const child = spawnDrainer();
  await child.ready;
  return child.run();
}

async function seed(extra = {}) {
  return prisma.pendingCheck.create({ data: {
    monitorId: randomUUID(), url: 'https://controlled.example.test',
    claimedAt: new Date(Date.now() - 30000), ...extra,
  } });
}

async function unusedPort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

before(async () => {
  await docker('run', '-d', '--name', postgresName,
    '-e', 'POSTGRES_PASSWORD=' + password,
    '-p', '127.0.0.1::5432', 'postgres:15-alpine');
  containers.push(postgresName);
  const stableRedisPort = await unusedPort();
  await docker('run', '-d', '--name', redisName, '-p', '127.0.0.1:' + stableRedisPort + ':6379',
    'redis:7-alpine', 'redis-server', '--save', '', '--appendonly', 'no');
  containers.push(redisName);
  const pgPort = (await docker('port', postgresName, '5432/tcp')).split(':').at(-1);
  const redisPort = (await docker('port', redisName, '6379/tcp')).split(':').at(-1);
  process.env.DATABASE_URL = 'postgresql://postgres:' + password + '@127.0.0.1:' + pgPort + '/postgres';
  process.env.REDIS_URL = 'redis://127.0.0.1:' + redisPort;
  process.env.OUTBOX_BATCH_SIZE = '2';

  await until(async () => {
    try { await docker('exec', postgresName, 'pg_isready', '-U', 'postgres'); return true; }
    catch { return false; }
  }, Boolean, 'PostgreSQL failed to start');

  const prismaCli = require.resolve('prisma/build/index.js', { paths: [path.join(root, 'packages/database')] });
  await execute(process.execPath, [prismaCli, 'migrate', 'deploy'], {
    cwd: path.join(root, 'packages/database'), env: process.env, timeout: 60000,
  });
  ({ prisma } = require('database'));
  ({ monitorQueue, alertQueue, redisConnection } = require('queue'));
  await monitorQueue.waitUntilReady();
}, { timeout: 120000 });

beforeEach(async () => {
  await prisma.pendingCheck.deleteMany();
  await monitorQueue.obliterate({ force: true });
});

async function stopChildren() {
  for (const child of children) {
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill();
    await exited;
  }
}
afterEach(stopChildren);

after(async () => {
  for (const child of children) {
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill();
    await exited;
  }
  redisConnection?.disconnect();
  await Promise.allSettled([
    prisma?.$disconnect(), monitorQueue?.close(), alertQueue?.close(),
  ]);
  for (const container of containers.reverse()) await docker('rm', '-f', container);
}, { timeout: 60000 });

test('publishes oldest rows in bounded batches and reports their age', { timeout: 120000 }, async () => {
  const rows = [];
  for (let i = 0; i < 5; i++) rows.push(await seed({ claimedAt: new Date(Date.now() - 30000 + i * 1000) }));
  const first = await drain();
  assert.equal(first.acknowledged, 2);
  assert.ok(await monitorQueue.getJob(rows[0].id));
  assert.ok(await monitorQueue.getJob(rows[1].id));
  assert.equal(await monitorQueue.getJob(rows[2].id), undefined);
  const event = first.output.split(String.fromCharCode(10)).map(line => {
    try { return JSON.parse(line); } catch { return null; }
  }).find(entry => entry?.event === 'outbox_batch_claimed');
  assert.equal(event.count, 2);
  assert.ok(event.oldestClaimedAgeMs >= 30000);
  assert.equal((await drain()).acknowledged, 2);
  assert.equal((await drain()).acknowledged, 1);
  assert.equal((await drain()).acknowledged, 0);
  assert.equal(await monitorQueue.getWaitingCount(), 5);
  assert.equal(await prisma.pendingCheck.count({ where: { publishedAt: { not: null } } }), 5);
});

test('skips terminal, started, published and currently leased rows', { timeout: 120000 }, async () => {
  await seed({ outcome: 'MISSED' });
  await seed({ startedAt: new Date() });
  await seed({ publishedAt: new Date() });
  await seed({ leaseToken: randomUUID(), leaseUntil: new Date(Date.now() + 60000) });
  const eligible = await seed();
  assert.equal((await drain()).acknowledged, 1);
  assert.ok(await monitorQueue.getJob(eligible.id));
  assert.equal(await monitorQueue.getWaitingCount(), 1);
});

test('concurrent drainers skip a locked row and publish disjoint batches', { timeout: 120000 }, async () => {
  const locked = await seed({ claimedAt: new Date(0) });
  for (let i = 0; i < 4; i++) await seed();
  let releaseLock, signalLocked;
  const unlocked = new Promise(resolve => { releaseLock = resolve; });
  const acquired = new Promise(resolve => { signalLocked = resolve; });
  const transaction = prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "PendingCheck" WHERE id = ${locked.id} FOR UPDATE`;
    signalLocked();
    await unlocked;
  }, { timeout: 25000 });
  try {
    await acquired;
    const first = spawnDrainer(), second = spawnDrainer();
    await Promise.all([first.ready, second.ready]);
    const results = await Promise.all([first.run(), second.run()]);
    assert.deepEqual(results.map(result => result.acknowledged), [2, 2]);
    assert.equal(await monitorQueue.getWaitingCount(), 4);
    assert.equal(await monitorQueue.getJob(locked.id), undefined);
  } finally {
    releaseLock();
    await transaction;
  }
  assert.equal((await drain()).acknowledged, 1);
  assert.equal(await monitorQueue.getWaitingCount(), 5);
});

test('failed Redis publication retains a jittered lease and retries after expiry', { timeout: 120000 }, async () => {
  const row = await seed();
  const child = spawnDrainer();
  await child.ready;
  const beforePublish = Date.now();
  await redisConnection.call('ACL', 'SETUSER', 'default', '-eval', '-evalsha');
  try {
    assert.equal((await child.run()).acknowledged, 0);
  } finally {
    await redisConnection.call('ACL', 'SETUSER', 'default', '+eval', '+evalsha');
  }
  const record = await prisma.pendingCheck.findUniqueOrThrow({ where: { id: row.id } });
  assert.equal(record.publishedAt, null);
  assert.ok(record.leaseUntil.getTime() >= beforePublish + 59000);
  assert.ok(record.leaseUntil.getTime() <= Date.now() + 90000);
  assert.equal((await drain()).acknowledged, 0);
  await prisma.pendingCheck.update({ where: { id: row.id }, data: { leaseUntil: new Date(0) } });
  assert.equal((await drain()).acknowledged, 1);
  assert.ok(await monitorQueue.getJob(row.id));
});

test('a stale publisher cannot acknowledge a reassigned claim', { timeout: 120000 }, async () => {
  const row = await seed();
  const first = spawnDrainer(), second = spawnDrainer();
  await Promise.all([first.ready, second.ready]);
  await redisConnection.call('CLIENT', 'PAUSE', '25000', 'WRITE');
  let firstRun, secondRun;
  try {
    firstRun = first.run();
    const firstClaim = await until(
      () => prisma.pendingCheck.findUniqueOrThrow({ where: { id: row.id } }),
      record => record.leaseToken, 'First drainer did not claim');
    await prisma.pendingCheck.update({ where: { id: row.id }, data: { leaseUntil: new Date(0) } });
    secondRun = second.run();
    await until(() => prisma.pendingCheck.findUniqueOrThrow({ where: { id: row.id } }),
      record => record.leaseToken && record.leaseToken !== firstClaim.leaseToken, 'Claim was not reassigned');
  } finally { await redisConnection.call('CLIENT', 'UNPAUSE'); }
  assert.equal((await firstRun).acknowledged, 0);
  assert.equal((await secondRun).acknowledged, 1);
  assert.equal(await monitorQueue.getWaitingCount(), 1);
  assert.ok((await prisma.pendingCheck.findUniqueOrThrow({ where: { id: row.id } })).publishedAt);
});

test('recovers an in-flight publication after Redis restarts', { timeout: 60000 }, async () => {
  const row = await seed();
  const child = spawnDrainer();
  await child.ready;
  await redisConnection.call('CLIENT', 'PAUSE', '30000', 'WRITE');
  const result = child.run();
  await until(() => prisma.pendingCheck.findUniqueOrThrow({ where: { id: row.id } }),
    record => record.leaseToken, 'Drainer did not claim');
  await docker('restart', redisName);
  assert.equal((await result).acknowledged, 1);
  assert.ok(await monitorQueue.getJob(row.id));
  assert.ok((await prisma.pendingCheck.findUniqueOrThrow({ where: { id: row.id } })).publishedAt);
});

test('scheduler startup recovers only one bounded batch', { timeout: 120000 }, async () => {
  for (let i = 0; i < 5; i++) await seed();
  const child = fork(path.join(root, 'apps/scheduler/dist/index.js'), [], {
    cwd: root, env: { ...process.env, SCHEDULER_INTERVAL_MS: '60000' },
    execArgv: [], stdio: 'ignore',
  });
  children.add(child);
  try {
    await until(() => prisma.pendingCheck.count({ where: { publishedAt: { not: null } } }),
      count => count === 2, 'Startup did not publish its bounded batch');
    assert.equal(await monitorQueue.getWaitingCount(), 2);
    assert.equal(await prisma.pendingCheck.count({ where: { publishedAt: null } }), 3);
  } finally {
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill();
    await exited;
    children.delete(child);
  }
});

test('keeps publication bounded with a large pending backlog', { timeout: 120000 }, async () => {
  await prisma.pendingCheck.createMany({ data: Array.from({ length: 5000 }, () => ({
    monitorId: randomUUID(), url: 'https://controlled.example.test',
  })) });
  assert.equal((await drain()).acknowledged, 2);
  assert.equal(await monitorQueue.getWaitingCount(), 2);
  assert.equal(await prisma.pendingCheck.count({ where: { publishedAt: null } }), 4998);
});

async function withMonitor(run) {
  const user = await prisma.user.create({ data: {
    email: randomUUID() + '@example.test', passwordHash: 'unused',
  } });
  try {
    const monitor = await prisma.monitor.create({ data: {
      userId: user.id, name: 'Persistence test', slug: randomUUID(),
      url: 'https://controlled.example.test', active: false,
    } });
    const { persistResult } = require('../../apps/worker/dist/processor/resultPersist.js');
    await run(monitor, result => persistResult({
      executionId: randomUUID(), monitorId: monitor.id, checkStatus: 'UP', statusCode: 200,
      responseTime: 10, error: null, failureReason: null, ...result,
    }));
  } finally {
    await prisma.user.delete({ where: { id: user.id } });
  }
}

test('persists a check and its monitor snapshot together', async () => {
  await withMonitor(async (monitor, persist) => {
    await persist({});
    const check = await prisma.check.findFirstOrThrow({ where: { monitorId: monitor.id } });
    const saved = await prisma.monitor.findUniqueOrThrow({ where: { id: monitor.id } });
    assert.equal(saved.status, 'UP');
    assert.equal(saved.latestResponseTime, 10);
    assert.deepEqual(saved.lastCheckedAt, check.checkedAt);
  });
});

test('rolls back the check when updating its monitor fails', async () => {
  await withMonitor(async (monitor, persist) => {
    await prisma.$executeRawUnsafe(`ALTER TABLE "Monitor" ADD CONSTRAINT reject_test_update CHECK ("latestResponseTime" IS DISTINCT FROM 123456)`);
    try {
      await assert.rejects(persist({ responseTime: 123456 }));
      assert.equal(await prisma.check.count({ where: { monitorId: monitor.id } }), 0);
      const saved = await prisma.monitor.findUniqueOrThrow({ where: { id: monitor.id } });
      assert.equal(saved.status, 'PENDING');
      assert.equal(saved.lastCheckedAt, null);
      assert.equal(saved.latestResponseTime, null);
    } finally {
      await prisma.$executeRawUnsafe('ALTER TABLE "Monitor" DROP CONSTRAINT reject_test_update');
    }
  });
});

test('concurrent results retain both checks and a coherent monitor snapshot', async () => {
  await withMonitor(async (monitor, persist) => {
    await Promise.all([
      persist({ checkStatus: 'UP', responseTime: 10 }),
      persist({ checkStatus: 'DOWN', statusCode: 503, responseTime: 20 }),
    ]);
    const checks = await prisma.check.findMany({ where: { monitorId: monitor.id } });
    assert.equal(checks.length, 2);
    assert.deepEqual(checks.map(check => check.status).sort(), ['DOWN', 'UP']);
    const saved = await prisma.monitor.findUniqueOrThrow({ where: { id: monitor.id } });
    const matching = checks.find(check => check.status === saved.status);
    assert.equal(saved.latestResponseTime, matching.responseTime);
    assert.deepEqual(saved.lastCheckedAt, matching.checkedAt);
  });
});


test('rejects duplicate execution results without changing the saved snapshot', async () => {
  await withMonitor(async (monitor, persist) => {
    const executionId = randomUUID();
    await persist({ executionId });
    await assert.rejects(persist({ executionId, checkStatus: 'DOWN', responseTime: 20 }),
      error => error.code === 'P2002');
    assert.equal(await prisma.check.count({ where: { executionId } }), 1);
    const saved = await prisma.monitor.findUniqueOrThrow({ where: { id: monitor.id } });
    assert.equal(saved.status, 'UP');
    assert.equal(saved.latestResponseTime, 10);
  });
});

test('concurrent deliveries of one execution save only one result', async () => {
  await withMonitor(async (monitor, persist) => {
    const executionId = randomUUID();
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => persist({ executionId })));
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    for (const result of results.filter(result => result.status === 'rejected')) {
      assert.equal(result.reason.code, 'P2002');
    }
    assert.equal(await prisma.check.count({ where: { monitorId: monitor.id } }), 1);
  });
});

test('requires an execution identity for new database records', async () => {
  await withMonitor(async (monitor, persist) => {
    for (const executionId of [null, '']) {
      await assert.rejects(prisma.check.create({ data: {
        monitorId: monitor.id, executionId, status: 'UP',
      } }));
    }
    assert.equal(await prisma.check.count({ where: { monitorId: monitor.id } }), 0);
    await persist({ executionId: 'legacy:existing-job' });
    assert.equal(await prisma.check.count({ where: { executionId: 'legacy:existing-job' } }), 1);
  });
});


test('the execution identity migration preserves legacy history', async () => {
  const { readFile } = require('node:fs/promises');
  const migration = await readFile(path.join(root,
    'packages/database/prisma/migrations/20261217010000_add_check_execution_id/migration.sql'), 'utf8');
  await prisma.$transaction(async tx => {
    await tx.$executeRawUnsafe('CREATE TEMP TABLE "Check" (id TEXT PRIMARY KEY) ON COMMIT DROP');
    await tx.$executeRawUnsafe(`INSERT INTO "Check" (id) VALUES ('old-one'), ('old-two')`);
    for (const statement of migration.split(';').filter(part => part.trim())) {
      await tx.$executeRawUnsafe(statement);
    }
    const legacy = await tx.$queryRawUnsafe('SELECT "executionId" FROM "Check"');
    assert.deepEqual(legacy, [{ executionId: null }, { executionId: null }]);
    await tx.$executeRawUnsafe(`INSERT INTO "Check" (id, "executionId") VALUES ('new', 'execution')`);
    await tx.$executeRawUnsafe('SAVEPOINT invalid_insert');
    await assert.rejects(tx.$executeRawUnsafe(`INSERT INTO "Check" (id) VALUES ('missing-identity')`));
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT invalid_insert');
  });
});
