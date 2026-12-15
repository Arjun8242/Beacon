const assert = require('node:assert/strict');
const { prisma } = require('database');
require.cache[require.resolve('queue')] = { exports: {} };
const timer = global.setInterval;
global.setInterval = () => ({});
const { claimAndOutbox } = require('../apps/scheduler/dist/scheduler');
global.setInterval = timer;

async function run() {
  const owner = await prisma.user.create({ data: { email: 'schedule@example.test', passwordHash: 'unused' } });
  for (const [name, age] of [['recent', 12], ['late', 192], ['long', 31536000]]) {
    const lastCheckedAt = name === 'recent' ? null : new Date('2026-01-01T00:00:00Z');
    const original = new Date(Date.now() - age * 1000);
    const monitor = await prisma.monitor.create({ data: {
      userId: owner.id, name, slug: name, url: 'https://example.test', interval: 60, nextCheckAt: original, lastCheckedAt,
    } });
    await Promise.all([claimAndOutbox(), claimAndOutbox()]);
    const records = await prisma.pendingCheck.findMany({ where: { monitorId: monitor.id } });
    const current = records.filter(r => r.outcome === null);
    assert.equal(current.length, 1);
    const slot = current[0];
    const skipped = Math.floor((slot.claimedAt - original) / 60000);
    assert.equal(slot.scheduledAt.getTime(), original.getTime() + skipped * 60000);
    const updated = await prisma.monitor.findUniqueOrThrow({ where: { id: monitor.id } });
    assert.equal(updated.nextCheckAt.getTime(), slot.scheduledAt.getTime() + 60000);
    assert.ok(updated.nextCheckAt > slot.claimedAt);
    assert.deepEqual(updated.lastCheckedAt, lastCheckedAt);
    assert.equal(records.length, skipped > 0 ? 2 : 1);
    if (skipped > 0) {
      const missed = records.find(r => r.outcome === 'MISSED');
      assert.equal(missed.missedSlots, BigInt(skipped));
      assert.equal(missed.scheduledAt.getTime(), original.getTime());
      assert.equal(missed.intervalSeconds, 60);
    }
    await claimAndOutbox();
    assert.equal(await prisma.pendingCheck.count({ where: { monitorId: monitor.id } }), records.length);
    await prisma.monitor.update({ where: { id: monitor.id }, data: { active: false } });
  }
  console.log('PASS cadence anchoring, bounded downtime recovery, concurrent claims and repeat ticks');
}
run().catch(e => { console.error(e.message); process.exitCode = 1; }).finally(() => prisma.$disconnect());
