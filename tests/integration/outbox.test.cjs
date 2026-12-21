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
    claimedAt: new Date(Date.now() - 30000), scheduledAt: new Date(), ...extra,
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
  process.env.JWT_SECRET = 'isolated-integration-secret';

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
  await prisma.pendingAlert.deleteMany();
  await alertQueue.obliterate({ force: true });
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
      url: 'https://controlled.example.test', active: true,
    } });
    const { persistResult } = require('../../apps/worker/dist/processor/resultPersist.js');
    await run(monitor, async result => { const inserted = await persistResult({
      executionId: 'legacy:' + randomUUID(), monitorId: monitor.id, checkStatus: 'UP', statusCode: 200,
      responseTime: 10, error: null, failureReason: null, ...result,
    }); await require('../../apps/worker/dist/processor/application').drainMonitor(monitor.id); return inserted; });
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


test('ignores duplicate execution results without changing the saved snapshot', async () => {
  await withMonitor(async (monitor, persist) => {
    const executionId = "legacy:" + randomUUID();
    await persist({ executionId });
    assert.equal(await persist({ executionId, checkStatus: 'DOWN', responseTime: 20 }), false);
    assert.equal(await prisma.check.count({ where: { executionId } }), 1);
    const saved = await prisma.monitor.findUniqueOrThrow({ where: { id: monitor.id } });
    assert.equal(saved.status, 'UP');
    assert.equal(saved.latestResponseTime, 10);
  });
});

test('concurrent deliveries of one execution save only one result', async () => {
  await withMonitor(async (monitor, persist) => {
    const executionId = "legacy:" + randomUUID();
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => persist({ executionId })));
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 10);
    assert.equal(results.filter(result => result.value === true).length, 1);
    assert.equal(results.filter(result => result.value === false).length, 9);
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


test('open incident migration rejects duplicate history and enforces uniqueness', async () => {
  const { readFile } = require('node:fs/promises');
  const migration = await readFile(path.join(root,
    'packages/database/prisma/migrations/20261221010000_one_open_incident/migration.sql'), 'utf8');
  const schema = 'incident_migration_test';
  const setup = `CREATE SCHEMA ${schema}; SET search_path TO ${schema};
    CREATE TABLE "Incident" ("monitorId" text, "resolvedAt" timestamp);`;
  try {
    await docker('exec', postgresName, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c',
      setup + ` INSERT INTO "Incident" VALUES ('monitor', NULL), ('monitor', '2026-01-01');`);
    await docker('exec', postgresName, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c',
      `SET search_path TO ${schema}; ` + migration);
    await assert.rejects(docker('exec', postgresName, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c',
      `INSERT INTO ${schema}."Incident" VALUES ('monitor', NULL)`), /duplicate key/);
  } finally { await docker('exec', postgresName, 'psql', '-U', 'postgres', '-c', `DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
  try {
    await docker('exec', postgresName, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c',
      setup + ` INSERT INTO "Incident" VALUES ('monitor', NULL), ('monitor', NULL);`);
    await assert.rejects(docker('exec', postgresName, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c',
      `SET search_path TO ${schema}; ` + migration), /Duplicate open incidents/);
    assert.equal(await docker('exec', postgresName, 'psql', '-U', 'postgres', '-At', '-c',
      `SELECT count(*) FROM ${schema}."Incident"`), '2');
  } finally { await docker('exec', postgresName, 'psql', '-U', 'postgres', '-c', `DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
});

test('concurrent distinct failures open one incident and one alert', async () => {
  await withMonitor(async (monitor, persist) => {
    await persist({ checkStatus: 'DOWN' });
    await persist({ checkStatus: 'DOWN' });
    assert.equal(await prisma.incident.count({ where: { monitorId: monitor.id } }), 0);
    await Promise.all(Array.from({ length: 6 }, () => persist({ checkStatus: 'DOWN' })));
    assert.equal(await prisma.incident.count({ where: { monitorId: monitor.id, resolvedAt: null } }), 1);
    assert.equal(await prisma.pendingAlert.count(), 1);
  });
});
test('ten duplicate failures apply the incident transition and completion once', { timeout: 30000 }, async () => {
  await withMonitor(async (monitor, persist) => {
    await persist({ checkStatus: 'DOWN' });
    await persist({ checkStatus: 'DOWN' });
    const execution = await seed({ monitorId: monitor.id });
    const results = await Promise.all(Array.from({ length: 10 }, () => persist({
      executionId: execution.id, checkStatus: 'DOWN',
    })));
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal(await prisma.check.count({ where: { monitorId: monitor.id } }), 3);
    assert.equal((await prisma.monitor.findUniqueOrThrow({ where: { id: monitor.id } })).consecutiveFailures, 3);
    assert.equal(await prisma.incident.count({ where: { monitorId: monitor.id } }), 1);
    assert.equal(await prisma.pendingAlert.count(), 1);
    assert.equal((await prisma.pendingCheck.findUniqueOrThrow({ where: { id: execution.id } })).outcome, 'COMPLETED');
    const recoveryId = "legacy:" + randomUUID();
    for (let i = 0; i < 10; i++) await persist({ executionId: recoveryId });
    assert.equal((await prisma.monitor.findUniqueOrThrow({ where: { id: monitor.id } })).consecutiveFailures, 0);
    assert.equal(await prisma.incident.count({ where: { monitorId: monitor.id, resolvedAt: { not: null } } }), 1);
    assert.equal(await prisma.pendingAlert.count(), 2);
  });
});

test('an alert intent failure rolls back all effects and allows a clean retry', async () => {
  await withMonitor(async (monitor, persist) => {
    await persist({ checkStatus: 'DOWN' });
    await persist({ checkStatus: 'DOWN' });
    const execution = await seed({ monitorId: monitor.id });
    await prisma.$executeRawUnsafe('ALTER TABLE "PendingAlert" ADD CONSTRAINT reject_alert CHECK (false)');
    try {
      await assert.rejects(persist({ executionId: execution.id, checkStatus: 'DOWN' }));
      assert.equal(await prisma.check.count({ where: { executionId: execution.id, applicationState: 'PENDING' } }), 1);
      assert.equal(await prisma.incident.count({ where: { monitorId: monitor.id } }), 0);
      assert.equal((await prisma.monitor.findUniqueOrThrow({ where: { id: monitor.id } })).consecutiveFailures, 2);
      assert.equal((await prisma.pendingCheck.findUniqueOrThrow({ where: { id: execution.id } })).outcome, 'COMPLETED');
    } finally {
      await prisma.$executeRawUnsafe('ALTER TABLE "PendingAlert" DROP CONSTRAINT reject_alert');
    }
    assert.equal(await persist({ executionId: execution.id, checkStatus: 'DOWN' }), false);
    assert.equal(await prisma.pendingAlert.count(), 1);
  });
});

test('a committed check is recovered after the worker dies before queue acknowledgement', { timeout: 30000 }, async () => {
  const { Worker, QUEUE_NAMES } = { ...require(require.resolve('bullmq', { paths: [require.resolve('queue')] })), ...require('queue') };
  const { processCheck } = require('../../apps/worker/dist/processor/processCheck');
  const { drainPendingAlerts } = require('../../apps/worker/dist/processor/alertOutbox');
  await withMonitor(async (monitor, persist) => {
    await persist({ checkStatus: 'DOWN' });
    await persist({ checkStatus: 'DOWN' });
    const execution = await seed({ monitorId: monitor.id });
    const child = fork(path.join(__dirname, 'checkWorkerProcess.cjs'), [], {
      cwd: root, env: process.env, execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    children.add(child);
    let committed = false;
    const ready = new Promise((resolve, reject) => {
      child.on('message', message => {
        if (message.ready) resolve();
        if (message.committed) committed = true;
        if (message.error) reject(new Error(message.error));
      });
      child.on('error', reject);
      child.on('exit', code => reject(new Error('Worker exited early: ' + code)));
    });
    await ready;
    const job = await monitorQueue.add('check', { checkId: execution.id, monitorId: monitor.id, url: monitor.url }, {
      jobId: execution.id, removeOnComplete: false, removeOnFail: false,
    });
    await until(async () => committed, Boolean, 'Worker did not commit');
    assert.equal((await prisma.check.findUniqueOrThrow({ where: { executionId: execution.id } })).applicationState, 'PENDING');
    assert.equal(await prisma.incident.count({ where: { monitorId: monitor.id } }), 0);
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill();
    await exited;
    children.delete(child);
    let probes = 0;
    const worker = new Worker(QUEUE_NAMES.MONITOR_CHECKS, job => processCheck(job, async () => {
      probes++;
      throw new Error('A committed check must not probe again');
    }), { connection: redisConnection, lockDuration: 1000, stalledInterval: 500 });
    try {
      await until(() => job.getState(), state => state === 'completed', 'Stalled job was not recovered');
      assert.equal(probes, 0);
      assert.equal(await prisma.check.count({ where: { executionId: execution.id } }), 1);
      assert.equal((await prisma.monitor.findUniqueOrThrow({ where: { id: monitor.id } })).consecutiveFailures, 3);
      assert.equal(await prisma.incident.count({ where: { monitorId: monitor.id } }), 1);
      assert.equal(await prisma.pendingAlert.count(), 1);
      assert.equal((await prisma.pendingCheck.findUniqueOrThrow({ where: { id: execution.id } })).outcome, 'COMPLETED');
      await drainPendingAlerts();
      assert.equal(await alertQueue.getWaitingCount(), 1);
    } finally { await worker.close(true); }
  });
});

test('terminal executions skip the probe and do not create a result', async () => {
  const { processCheck } = require('../../apps/worker/dist/processor/processCheck');
  await withMonitor(async (monitor) => {
    for (const outcome of ['COMPLETED', 'FAILED', 'MISSED', 'CANCELLED']) {
      const execution = await seed({ monitorId: monitor.id, outcome, applicationState: 'SKIPPED' });
      await processCheck({ id: execution.id, data: { checkId: execution.id, monitorId: monitor.id, url: monitor.url } },
        async () => { throw new Error('Terminal executions must not probe'); });
    }
    assert.equal(await prisma.check.count({ where: { monitorId: monitor.id } }), 0);
  });
});

test('legacy queued retries reuse the same result without probing twice', async () => {
  const { processCheck } = require('../../apps/worker/dist/processor/processCheck');
  await withMonitor(async (monitor) => {
    let probes = 0;
    const job = { id: randomUUID(), data: { monitorId: monitor.id, url: monitor.url } };
    const probe = async () => {
      probes++;
      return { checkStatus: 'DOWN', statusCode: 503, responseTime: 10, error: null, failureReason: null };
    };
    for (let i = 0; i < 10; i++) await processCheck(job, probe);
    assert.equal(probes, 1);
    assert.equal(await prisma.check.count({ where: { monitorId: monitor.id } }), 1);
    assert.equal((await prisma.monitor.findUniqueOrThrow({ where: { id: monitor.id } })).consecutiveFailures, 1);
  });
});

test('Redis publication failure leaves a durable alert that can be retried', async () => {
  const { drainPendingAlerts } = require('../../apps/worker/dist/processor/alertOutbox');
  await withMonitor(async (monitor, persist) => {
    for (let i = 0; i < 3; i++) await persist({ checkStatus: 'DOWN' });
    await redisConnection.call('ACL', 'SETUSER', 'default', '-eval', '-evalsha');
    try { await assert.rejects(drainPendingAlerts()); }
    finally { await redisConnection.call('ACL', 'SETUSER', 'default', '+eval', '+evalsha'); }
    assert.equal(await prisma.pendingAlert.count({ where: { publishedAt: null } }), 1);
    await drainPendingAlerts();
    assert.equal(await alertQueue.getWaitingCount(), 1);
    assert.equal(await prisma.pendingAlert.count({ where: { publishedAt: { not: null } } }), 1);
  });
});

test('publication acknowledgement failure does not redeliver a completed alert', { timeout: 30000 }, async () => {
  const { Worker } = require(require.resolve('bullmq', { paths: [require.resolve('queue')] }));
  const { QUEUE_NAMES } = require('queue');
  const { drainPendingAlerts } = require('../../apps/worker/dist/processor/alertOutbox');
  await withMonitor(async (monitor, persist) => {
    for (let i = 0; i < 3; i++) await persist({ checkStatus: 'DOWN' });
    const alert = await prisma.pendingAlert.findFirstOrThrow();
    let deliveries = 0;
    const consumer = new Worker(QUEUE_NAMES.ALERT_NOTIFICATIONS, async () => { deliveries++; }, { connection: redisConnection });
    await prisma.$executeRawUnsafe('ALTER TABLE "PendingAlert" ADD CONSTRAINT reject_ack CHECK ("publishedAt" IS NULL)');
    try {
      await assert.rejects(drainPendingAlerts());
      await until(async () => (await alertQueue.getJob(alert.id))?.getState(), state => state === 'completed', 'Alert did not complete');
      assert.equal(deliveries, 1);
    } finally {
      await prisma.$executeRawUnsafe('ALTER TABLE "PendingAlert" DROP CONSTRAINT reject_ack');
      await consumer.close(true);
    }
    await drainPendingAlerts();
    assert.equal(await alertQueue.getWaitingCount(), 0);
    assert.equal(await alertQueue.getCompletedCount(), 1);
    assert.ok((await prisma.pendingAlert.findUniqueOrThrow({ where: { id: alert.id } })).publishedAt);
  });
});


test('a database failure causes a real queue retry instead of completing the execution', { timeout: 30000 }, async () => {
  const { Worker } = require(require.resolve('bullmq', { paths: [require.resolve('queue')] }));
  const { QUEUE_NAMES } = require('queue');
  const { processCheck } = require('../../apps/worker/dist/processor/processCheck');
  await withMonitor(async monitor => {
    const execution = await seed({ monitorId: monitor.id });
    await prisma.$executeRawUnsafe('ALTER TABLE "Monitor" ADD CONSTRAINT reject_result CHECK ("latestResponseTime" IS DISTINCT FROM 123456)');
    let probes = 0, releaseRetry;
    const retryReady = new Promise(resolve => { releaseRetry = resolve; });
    const worker = new Worker(QUEUE_NAMES.MONITOR_CHECKS, job => processCheck(job, async () => {
      probes++;
      if (probes > 1) await retryReady;
      return { checkStatus: 'DOWN', statusCode: 503, responseTime: 123456, error: null, failureReason: null };
    }), { connection: redisConnection });
    const failed = new Promise(resolve => worker.once('failed', resolve));
    try {
      const job = await monitorQueue.add('check', { checkId: execution.id, monitorId: monitor.id, url: monitor.url }, {
        jobId: execution.id, attempts: 2, removeOnComplete: false, removeOnFail: false,
      });
      await failed;
      assert.equal(await prisma.check.count({ where: { executionId: execution.id, applicationState: 'PENDING' } }), 1);
      assert.equal((await prisma.pendingCheck.findUniqueOrThrow({ where: { id: execution.id } })).outcome, 'COMPLETED');
      await prisma.$executeRawUnsafe('ALTER TABLE "Monitor" DROP CONSTRAINT reject_result');
      releaseRetry();
      await until(() => job.getState(), state => state === 'completed', 'Database retry did not complete');
      assert.equal(probes, 1);
      assert.equal(await prisma.check.count({ where: { executionId: execution.id } }), 1);
      assert.equal((await prisma.monitor.findUniqueOrThrow({ where: { id: monitor.id } })).consecutiveFailures, 1);
      assert.equal((await prisma.pendingCheck.findUniqueOrThrow({ where: { id: execution.id } })).outcome, 'COMPLETED');
    } finally {
      releaseRetry();
      await worker.close(true);
      await prisma.$executeRawUnsafe('ALTER TABLE "Monitor" DROP CONSTRAINT IF EXISTS reject_result');
    }
  });
});

test('worker startup publishes durable alerts left by an earlier process', { timeout: 30000 }, async () => {
  await withMonitor(async (monitor, persist) => {
    for (let i = 0; i < 3; i++) await persist({ checkStatus: 'DOWN' });
    const child = fork(path.join(root, 'apps/worker/dist/index.js'), [], {
      cwd: root, env: process.env, execArgv: [], stdio: 'ignore',
    });
    children.add(child);
    try {
      await until(() => prisma.pendingAlert.count({ where: { publishedAt: { not: null } } }),
        count => count === 1, 'Worker did not recover pending alerts');
      assert.equal(await alertQueue.getWaitingCount(), 1);
    } finally {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill();
      await exited;
      children.delete(child);
    }
  });
});


test('later completed slots wait and drain in scheduled order', async () => {
  await withMonitor(async (monitor, persist) => {
    const firstAt = new Date(Date.now() - 10000), secondAt = new Date(Date.now() - 5000);
    const first = await seed({ monitorId: monitor.id, scheduledAt: firstAt, reconcileAfter: new Date(Date.now() + 60000) });
    const second = await seed({ monitorId: monitor.id, scheduledAt: secondAt });
    await persist({ executionId: second.id, checkStatus: 'UP' });
    let saved = await prisma.monitor.findUniqueOrThrow({ where: { id: monitor.id } });
    assert.equal(saved.lastAppliedScheduledAt, null);
    assert.equal(await prisma.check.count({ where: { executionId: second.id, appliedAt: null } }), 1);
    await persist({ executionId: first.id, checkStatus: 'DOWN', statusCode: 503 });
    saved = await prisma.monitor.findUniqueOrThrow({ where: { id: monitor.id } });
    assert.deepEqual(saved.lastAppliedScheduledAt, secondAt);
    assert.equal(saved.status, 'UP');
    assert.equal(saved.consecutiveFailures, 0);
    assert.equal(await prisma.check.count({ where: { appliedAt: { not: null } } }), 2);
  });
});

test('expires unresolved earlier slots, resets the failure streak, then applies later results', async () => {
  await withMonitor(async (monitor, persist) => {
    await persist({ checkStatus: 'DOWN' });
    await persist({ checkStatus: 'DOWN' });
    await prisma.monitor.update({ where: { id: monitor.id }, data: { lastAppliedScheduledAt: new Date(Date.now() - 20000) } });
    const missingAt = new Date(Date.now() - 10000), laterAt = new Date(Date.now() - 5000);
    const missing = await seed({ monitorId: monitor.id, scheduledAt: missingAt, reconcileAfter: new Date(0), applicationDeadline: new Date(0) });
    const later = await seed({ monitorId: monitor.id, scheduledAt: laterAt });
    await persist({ executionId: later.id, checkStatus: 'DOWN', statusCode: 503 });
    const expired = await prisma.pendingCheck.findUniqueOrThrow({ where: { id: missing.id } });
    assert.equal(expired.outcome, 'MISSED');
    const saved = await prisma.monitor.findUniqueOrThrow({ where: { id: monitor.id } });
    assert.equal(saved.consecutiveFailures, 1);
    assert.deepEqual(saved.lastAppliedScheduledAt, laterAt);
    assert.equal(saved.status, 'DOWN');
  });
});

test('older results are retained but cannot overwrite a newer applied slot', async () => {
  await withMonitor(async (monitor, persist) => {
    const olderAt = new Date(Date.now() - 20000), newerAt = new Date(Date.now() - 10000);
    await prisma.monitor.update({ where: { id: monitor.id }, data: { lastAppliedScheduledAt: newerAt, status: 'UP' } });
    const older = await seed({ monitorId: monitor.id, scheduledAt: olderAt });
    await persist({ executionId: older.id, checkStatus: 'DOWN', statusCode: 503 });
    const saved = await prisma.monitor.findUniqueOrThrow({ where: { id: monitor.id } });
    assert.deepEqual(saved.lastAppliedScheduledAt, newerAt);
    assert.equal(saved.status, 'UP');
    assert.equal(saved.consecutiveFailures, 0);
    assert.equal(await prisma.check.count({ where: { executionId: older.id } }), 1);
    assert.equal(await prisma.check.count({ where: { executionId: older.id, appliedAt: null } }), 1);
  });
});


async function saveScheduled(execution, status = 'DOWN') {
  return require('../../apps/worker/dist/processor/resultPersist').persistResult({
    executionId: execution.id, monitorId: execution.monitorId, checkStatus: status,
    statusCode: status === 'UP' ? 200 : 503, responseTime: 10, error: null, failureReason: null,
  });
}
const application = () => require('../../apps/worker/dist/processor/application');

test('completion survives a crash before application and duplicate recovery applies once', async () => {
  await withMonitor(async monitor => {
    const execution = await seed({ monitorId: monitor.id });
    await saveScheduled(execution);
    assert.equal((await prisma.pendingCheck.findUniqueOrThrow({ where: { id: execution.id } })).outcome, 'COMPLETED');
    assert.equal((await prisma.monitor.findUniqueOrThrow({ where: { id: monitor.id } })).status, 'PENDING');
    assert.equal((await prisma.check.findUniqueOrThrow({ where: { executionId: execution.id } })).applicationState, 'PENDING');
    await Promise.all(Array.from({ length: 10 }, () => application().drainMonitor(monitor.id)));
    assert.equal((await prisma.monitor.findUniqueOrThrow({ where: { id: monitor.id } })).consecutiveFailures, 1);
    assert.equal((await prisma.check.findUniqueOrThrow({ where: { executionId: execution.id } })).applicationState, 'APPLIED');
    assert.equal(await saveScheduled(execution), false);
  });
});

test('only a contiguous prefix drains across multiple missing slots and compressed ranges', async () => {
  await withMonitor(async monitor => {
    const base = Date.now() - 300000;
    const slots = [];
    for (let i = 0; i < 4; i++) slots.push(await seed({ monitorId: monitor.id,
      scheduledAt: new Date(base + i * 60000), applicationDeadline: new Date(Date.now() + 60000) }));
    await saveScheduled(slots[3]);
    await prisma.pendingCheck.update({ where: { id: slots[0].id }, data: { applicationDeadline: new Date(0) } });
    await application().drainMonitor(monitor.id);
    assert.equal((await prisma.pendingCheck.findUniqueOrThrow({ where: { id: slots[0].id } })).outcome, 'MISSED');
    assert.equal((await prisma.monitor.findUniqueOrThrow({ where: { id: monitor.id } })).status, 'PENDING');
    await prisma.pendingCheck.update({ where: { id: slots[1].id }, data: { outcome: 'FAILED' } });
    await prisma.pendingCheck.update({ where: { id: slots[2].id }, data: { outcome: 'MISSED', missedSlots: 1, intervalSeconds: 60 } });
    await application().recoverApplications();
    assert.equal((await prisma.monitor.findUniqueOrThrow({ where: { id: monitor.id } })).consecutiveFailures, 1);
    const range = await seed({ monitorId: monitor.id, scheduledAt: new Date(base + 240000), missedSlots: 3, intervalSeconds: 60, outcome: 'MISSED' });
    await application().drainMonitor(monitor.id);
    const state = await prisma.monitor.findUniqueOrThrow({ where: { id: monitor.id } });
    assert.equal(state.consecutiveFailures, 0);
    assert.equal(state.lastAppliedScheduledAt.getTime(), range.scheduledAt.getTime() + 120000);
    assert.equal(await prisma.incident.count({ where: { monitorId: monitor.id } }), 0);
  });
});

test('late observations stay historical and fixed deadlines do not move on retry', async () => {
  await withMonitor(async monitor => {
    const execution = await seed({ monitorId: monitor.id, applicationDeadline: new Date(0) });
    await require('../../apps/worker/dist/processor/execution').startExecution(execution.id);
    assert.equal((await prisma.pendingCheck.findUniqueOrThrow({ where: { id: execution.id } })).applicationDeadline.getTime(), 0);
    await Promise.all([saveScheduled(execution), application().drainMonitor(monitor.id)]);
    await application().drainMonitor(monitor.id);
    const check = await prisma.check.findUniqueOrThrow({ where: { executionId: execution.id } });
    assert.equal(check.applicationState, 'SKIPPED');
    assert.equal((await prisma.pendingCheck.findUniqueOrThrow({ where: { id: execution.id } })).outcome, 'MISSED');
    assert.equal((await prisma.monitor.findUniqueOrThrow({ where: { id: monitor.id } })).status, 'PENDING');
  });
});

test('new-format jobs missing their ledger cannot fall back to legacy application', async () => {
  await withMonitor(async monitor => {
    await assert.rejects(saveScheduled({ id: randomUUID(), monitorId: monitor.id }), /Missing execution/);
    await assert.rejects(require('../../apps/worker/dist/processor/processCheck').processCheck({
      id: randomUUID(), data: { checkId: randomUUID(), monitorId: monitor.id, url: monitor.url },
    }, async () => { throw new Error('must not probe'); }), /Missing execution/);
    assert.equal(await prisma.check.count({ where: { monitorId: monitor.id } }), 0);
  });
});

test('startup and periodic recovery progress without Redis or new observations', { timeout: 30000 }, async () => {
  await withMonitor(async monitor => {
    const first = await seed({ monitorId: monitor.id, scheduledAt: new Date(Date.now() - 1000) });
    await saveScheduled(first, 'UP');
    const child = fork(path.join(root, 'apps/worker/dist/index.js'), [], {
      cwd: root, env: { ...process.env, REDIS_URL: 'redis://127.0.0.1:1' }, execArgv: [], stdio: 'ignore',
    });
    children.add(child);
    try {
      await until(() => prisma.pendingCheck.findUniqueOrThrow({ where: { id: first.id } }), row => row.applicationState === 'APPLIED', 'Startup recovery failed');
      const expired = await seed({ monitorId: monitor.id, scheduledAt: new Date(), applicationDeadline: new Date(0) });
      await until(() => prisma.pendingCheck.findUniqueOrThrow({ where: { id: expired.id } }), row => row.applicationState === 'SKIPPED', 'Periodic recovery failed');
    } finally {
      const exited = new Promise(resolve => child.once('exit', resolve)); child.kill(); await exited; children.delete(child);
    }
  });
});

test('ordering migration preserves verified history and rejects ambiguous execution metadata', async () => {
  const { readFile } = require('node:fs/promises');
  const migration = await readFile(path.join(root, 'packages/database/prisma/migrations/20261217030000_order_check_results/migration.sql'), 'utf8');
  const schema = 'migration_test';
  const setup = `CREATE SCHEMA ${schema}; SET search_path TO ${schema};
    CREATE TABLE "Monitor" (id text PRIMARY KEY);
    CREATE TABLE "Check" (id text PRIMARY KEY, "executionId" text, "checkedAt" timestamp);
    CREATE TABLE "PendingCheck" (id text PRIMARY KEY, "monitorId" text, outcome text, "scheduledAt" timestamp, "claimedAt" timestamp);
    INSERT INTO "Monitor" VALUES ('monitor');
    INSERT INTO "PendingCheck" VALUES ('done', 'monitor', 'COMPLETED', '2026-01-01', '2026-01-01'), ('waiting', 'monitor', NULL, '2026-01-02', '2026-01-02');
    INSERT INTO "Check" VALUES ('history', 'done', '2026-01-01'), ('legacy', NULL, '2025-01-01');`;
  try {
    await docker('exec', postgresName, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', setup);
    await docker('exec', postgresName, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', `SET search_path TO ${schema}; ` + migration);
    const result = await docker('exec', postgresName, 'psql', '-U', 'postgres', '-At', '-c', `SET search_path TO ${schema}; SELECT count(*) FROM "Check" WHERE "applicationState"='APPLIED'; SELECT "applicationState" FROM "PendingCheck" WHERE id='waiting'; SELECT "lastAppliedScheduledAt"::date FROM "Monitor";`);
    assert.match(result, /2\s+PENDING\s+2026-01-01/);
  } finally { await docker('exec', postgresName, 'psql', '-U', 'postgres', '-c', `DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
  try {
    await docker('exec', postgresName, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', setup + ` UPDATE "PendingCheck" SET "scheduledAt"=NULL WHERE id='waiting';`);
    await assert.rejects(docker('exec', postgresName, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', `SET search_path TO ${schema}; ` + migration), /Ambiguous history/);
    const result = await docker('exec', postgresName, 'psql', '-U', 'postgres', '-At', '-c', `SELECT count(*) FROM ${schema}."Check";`);
    assert.equal(result, '2');
  } finally { await docker('exec', postgresName, 'psql', '-U', 'postgres', '-c', `DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
});


test('three out-of-order observations apply by slot rather than completion time', async () => {
  await withMonitor(async monitor => {
    const base = Date.now() - 30000;
    const slots = [];
    for (let i = 0; i < 3; i++) slots.push(await seed({ monitorId: monitor.id, scheduledAt: new Date(base + i * 1000) }));
    await saveScheduled(slots[2], 'DOWN');
    await saveScheduled(slots[0], 'DOWN');
    await Promise.all([application().drainMonitor(monitor.id), application().drainMonitor(monitor.id)]);
    assert.equal((await prisma.monitor.findUniqueOrThrow({ where: { id: monitor.id } })).consecutiveFailures, 1);
    await saveScheduled(slots[1], 'UP');
    await application().drainMonitor(monitor.id);
    const state = await prisma.monitor.findUniqueOrThrow({ where: { id: monitor.id } });
    assert.equal(state.status, 'DOWN');
    assert.equal(state.consecutiveFailures, 1);
    assert.deepEqual(state.lastAppliedScheduledAt, slots[2].scheduledAt);
    assert.equal(await prisma.incident.count({ where: { monitorId: monitor.id } }), 0);
  });
});

test('application recovery bounds each monitor batch and continues on the next pass', async () => {
  await withMonitor(async monitor => {
    const base = Date.now() - 200000;
    await prisma.pendingCheck.createMany({ data: Array.from({ length: 101 }, (_, i) => ({
      monitorId: monitor.id, url: monitor.url, scheduledAt: new Date(base + i * 1000), applicationDeadline: new Date(0),
    })) });
    await application().drainMonitor(monitor.id);
    assert.equal(await prisma.pendingCheck.count({ where: { monitorId: monitor.id, applicationState: 'SKIPPED' } }), 100);
    await application().recoverApplications();
    assert.equal(await prisma.pendingCheck.count({ where: { monitorId: monitor.id, applicationState: 'PENDING' } }), 0);
  });
});


test('paused monitors skip probes and leave their status unchanged', async () => {
  const { processCheck } = require('../../apps/worker/dist/processor/processCheck');
  await withMonitor(async monitor => {
    const execution = await seed({ monitorId: monitor.id });
    await prisma.monitor.update({ where: { id: monitor.id }, data: { active: false, status: 'PAUSED' } });
    let probes = 0;
    await processCheck({ id: execution.id, data: { checkId: execution.id, monitorId: monitor.id, url: monitor.url } }, async () => { probes++; throw new Error('unexpected probe'); });
    assert.equal(probes, 0);
    assert.equal(await prisma.check.count({ where: { monitorId: monitor.id } }), 0);
    assert.equal((await prisma.monitor.findUniqueOrThrow({ where: { id: monitor.id } })).status, 'PAUSED');
    assert.equal((await prisma.pendingCheck.findUniqueOrThrow({ where: { id: execution.id } })).outcome, 'CANCELLED');
  });
});

test('pause during a probe prevents persistence and incident effects', async () => {
  const { processCheck } = require('../../apps/worker/dist/processor/processCheck');
  await withMonitor(async monitor => {
    const execution = await seed({ monitorId: monitor.id });
    await processCheck({ id: execution.id, data: { checkId: execution.id, monitorId: monitor.id, url: monitor.url } }, async () => {
      await prisma.monitor.update({ where: { id: monitor.id }, data: { active: false, status: 'PAUSED' } });
      return { checkStatus: 'DOWN', statusCode: 503, responseTime: 10, error: null, failureReason: null };
    });
    assert.equal(await prisma.check.count({ where: { monitorId: monitor.id } }), 0);
    assert.equal(await prisma.incident.count({ where: { monitorId: monitor.id } }), 0);
    assert.equal((await prisma.monitor.findUniqueOrThrow({ where: { id: monitor.id } })).status, 'PAUSED');
    assert.equal((await prisma.pendingCheck.findUniqueOrThrow({ where: { id: execution.id } })).outcome, 'CANCELLED');
  });
});

test('pause skips saved but unapplied results and later resume cannot replay them', async () => {
  await withMonitor(async monitor => {
    const execution = await seed({ monitorId: monitor.id });
    await saveScheduled(execution, 'DOWN');
    await prisma.monitor.update({ where: { id: monitor.id }, data: { active: false, status: 'PAUSED' } });
    await application().recoverApplications();
    assert.equal((await prisma.check.findUniqueOrThrow({ where: { executionId: execution.id } })).applicationState, 'SKIPPED');
    assert.equal((await prisma.monitor.findUniqueOrThrow({ where: { id: monitor.id } })).status, 'PAUSED');
    await prisma.monitor.update({ where: { id: monitor.id }, data: { active: true, status: 'PENDING' } });
    await application().drainMonitor(monitor.id);
    assert.equal((await prisma.monitor.findUniqueOrThrow({ where: { id: monitor.id } })).status, 'PENDING');
  });
});


test('pause and immediate resume cannot replay queued or saved work', async () => {
  process.env.JWT_SECRET = 'isolated-integration-secret';
  const { pause, resume } = require('../../apps/api/dist/monitorService');
  await withMonitor(async monitor => {
    const queued = await seed({ monitorId: monitor.id });
    const saved = await seed({ monitorId: monitor.id });
    await saveScheduled(saved, 'DOWN');
    await pause(monitor.id, monitor.userId);
    await resume(monitor.id, monitor.userId);
    await application().drainMonitor(monitor.id);
    assert.equal((await prisma.pendingCheck.findUniqueOrThrow({ where: { id: queued.id } })).outcome, 'CANCELLED');
    assert.equal((await prisma.check.findUniqueOrThrow({ where: { executionId: saved.id } })).applicationState, 'SKIPPED');
    assert.equal((await prisma.monitor.findUniqueOrThrow({ where: { id: monitor.id } })).status, 'PENDING');
  });
});

test('URL change invalidates a queued job before probe', async () => {
  const { update } = require('../../apps/api/dist/monitorService');
  const { processCheck } = require('../../apps/worker/dist/processor/processCheck');
  await withMonitor(async monitor => {
    const execution = await seed({ monitorId: monitor.id, url: monitor.url });
    await update(monitor.id, monitor.userId, { url: 'https://new.example.test' });
    let probes = 0;
    await processCheck({ id: execution.id, data: { checkId: execution.id, monitorId: monitor.id, url: monitor.url, configVersion: 1 } }, async () => { probes++; throw Error('unexpected'); });
    assert.equal(probes, 0);
    assert.equal((await prisma.pendingCheck.findUniqueOrThrow({ where: { id: execution.id } })).outcome, 'CANCELLED');
  });
});

test('interval change during probe cannot persist an old result', async () => {
  const { update } = require('../../apps/api/dist/monitorService');
  const { processCheck } = require('../../apps/worker/dist/processor/processCheck');
  await withMonitor(async monitor => {
    const execution = await seed({ monitorId: monitor.id, url: monitor.url });
    await processCheck({ id: execution.id, data: { checkId: execution.id, monitorId: monitor.id, url: monitor.url, configVersion: 1 } }, async () => {
      await update(monitor.id, monitor.userId, { interval: 120 });
      return { checkStatus: 'DOWN', statusCode: 503, responseTime: 10, error: null, failureReason: null };
    });
    assert.equal(await prisma.check.count({ where: { executionId: execution.id } }), 0);
    assert.equal((await prisma.pendingCheck.findUniqueOrThrow({ where: { id: execution.id } })).outcome, 'CANCELLED');
  });
});

test('name edits preserve the version and new checks use the updated method', async () => {
  const { update } = require('../../apps/api/dist/monitorService');
  await withMonitor(async monitor => {
    await update(monitor.id, monitor.userId, { name: 'Renamed' });
    assert.equal((await prisma.monitor.findUniqueOrThrow({ where: { id: monitor.id } })).configVersion, 1);
    await update(monitor.id, monitor.userId, { url: 'https://new.example.test' });
    assert.equal((await prisma.monitor.findUniqueOrThrow({ where: { id: monitor.id } })).configVersion, 2);
    await update(monitor.id, monitor.userId, { method: 'HEAD' });
    const changed = await prisma.monitor.findUniqueOrThrow({ where: { id: monitor.id } });
    assert.equal(changed.configVersion, 3);
    await prisma.monitor.update({ where: { id: monitor.id }, data: { nextCheckAt: new Date(0) } });
    const scheduler = require('../../apps/scheduler/dist/scheduler');
    try { await scheduler.claimAndOutbox(); } finally { clearInterval(scheduler.schedulerTimer); }
    const pending = await prisma.pendingCheck.findFirstOrThrow({ where: { monitorId: monitor.id, outcome: null } });
    assert.equal(pending.configVersion, 3);
    assert.equal(pending.url, changed.url);
    assert.equal(pending.method, 'HEAD');
    const { drainStaleOutbox } = require('../../apps/scheduler/dist/outboxDrainer');
    await drainStaleOutbox();
    const job = await monitorQueue.getJob(pending.id);
    assert.equal(job.data.method, 'HEAD');
    const { processCheck } = require('../../apps/worker/dist/processor/processCheck');
    let observedMethod;
    await processCheck(job, async (_url, method) => {
      observedMethod = method;
      return { checkStatus: 'UP', statusCode: 200, responseTime: 1, error: null, failureReason: null };
    });
    assert.equal(observedMethod, 'HEAD');
  });
});


test('deleting a monitor cancels queued work and retains its execution ledger', async () => {
  const { remove } = require('../../apps/api/dist/monitorService');
  const { processCheck } = require('../../apps/worker/dist/processor/processCheck');
  await withMonitor(async monitor => {
    const queued = await seed({ monitorId: monitor.id });
    const saved = await seed({ monitorId: monitor.id });
    await saveScheduled(saved, 'DOWN');
    await remove(monitor.id, monitor.userId);
    let probes = 0;
    await processCheck({ id: queued.id, data: { checkId: queued.id, monitorId: monitor.id, url: monitor.url } },
      async () => { probes++; throw new Error('deleted monitor must not probe'); });
    assert.equal(probes, 0);
    assert.equal((await prisma.pendingCheck.findUniqueOrThrow({ where: { id: queued.id } })).outcome, 'CANCELLED');
    assert.equal((await prisma.pendingCheck.findUniqueOrThrow({ where: { id: saved.id } })).applicationState, 'SKIPPED');
    assert.equal(await prisma.check.count({ where: { monitorId: monitor.id } }), 0);
    assert.equal(await prisma.incident.count({ where: { monitorId: monitor.id } }), 0);
  });
});

test('deletion during a probe cannot save a result or retry forever', async () => {
  const { remove } = require('../../apps/api/dist/monitorService');
  const { processCheck } = require('../../apps/worker/dist/processor/processCheck');
  await withMonitor(async monitor => {
    const execution = await seed({ monitorId: monitor.id });
    await processCheck({ id: execution.id, data: { checkId: execution.id, monitorId: monitor.id, url: monitor.url } }, async () => {
      await remove(monitor.id, monitor.userId);
      return { checkStatus: 'DOWN', statusCode: 503, responseTime: 10, error: null, failureReason: null };
    });
    assert.equal(await prisma.check.count({ where: { monitorId: monitor.id } }), 0);
    assert.equal((await prisma.pendingCheck.findUniqueOrThrow({ where: { id: execution.id } })).outcome, 'CANCELLED');
    assert.equal(await prisma.pendingAlert.count(), 0);
  });
});


test('deletion discards unpublished alerts for the removed monitor', async () => {
  const { remove } = require('../../apps/api/dist/monitorService');
  await withMonitor(async (monitor, persist) => {
    for (let i = 0; i < 3; i++) await persist({ checkStatus: 'DOWN' });
    assert.equal(await prisma.pendingAlert.count(), 1);
    await remove(monitor.id, monitor.userId);
    assert.equal(await prisma.pendingAlert.count(), 0);
    assert.equal(await prisma.incident.count({ where: { monitorId: monitor.id } }), 0);
    assert.equal(await prisma.check.count({ where: { monitorId: monitor.id } }), 0);
  });
});
