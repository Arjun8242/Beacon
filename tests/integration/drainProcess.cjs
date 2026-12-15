const { prisma } = require('database');
const { monitorQueue, alertQueue, redisConnection } = require('queue');
const { drainStaleOutbox } = require('../../apps/scheduler/dist/outboxDrainer');

async function main() {
  await monitorQueue.waitUntilReady();
  process.send({ ready: true });
  await new Promise(resolve => process.once('message', resolve));
  const acknowledged = await drainStaleOutbox();
  process.send({ acknowledged });
}
main().catch(error => {
  process.send({ error: error.message });
  process.exitCode = 1;
}).finally(async () => {
  await Promise.all([monitorQueue.close(), alertQueue.close(), prisma.$disconnect()]);
  redisConnection.disconnect();
  process.disconnect();
});
