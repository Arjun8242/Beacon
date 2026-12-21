import { env } from './config/env';
import { prisma } from 'database';
import { CreateMonitorSchema, CreateMonitorDTO, slugify, MonitorStatus } from 'shared';

// ── helpers ────────────────────────────────────────────────────────────────

function notFound() {
  return Object.assign(new Error('Monitor not found'), { statusCode: 404 });
}

/** Fetch a monitor and verify it belongs to the requesting user. */
async function findOwned(monitorId: string, userId: string) {
  const monitor = await prisma.monitor.findUnique({ where: { id: monitorId } });
  if (!monitor || monitor.userId !== userId) throw notFound();
  return monitor;
}

// ── service functions ──────────────────────────────────────────────────────

export async function create(userId: string, data: CreateMonitorDTO) {
  // Validate input (CreateMonitorSchema already applied by validate middleware,
  // but we parse again here so the service is self-contained)
  const parsed = CreateMonitorSchema.parse(data);
  return prisma.$transaction(async tx => {
    // Serialize creates for this owner so simultaneous requests cannot claim the same slot.
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
    const count = await tx.monitor.count({ where: { userId } });
    if (count >= env.MAX_MONITORS_PER_USER) {
      throw Object.assign(new Error('Monitor limit reached'), { statusCode: 409 });
    }

    return tx.monitor.create({ data: { ...parsed, userId, slug: slugify(parsed.name) } });
  }, { isolationLevel: 'ReadCommitted' });
}

export async function listByUser(userId: string, page: number, limit: number) {
  const skip = (page - 1) * limit;

  const [monitors, total] = await prisma.$transaction([
    prisma.monitor.findMany({
      where: { userId },
      skip,
      take: limit,
      orderBy: { createdAt: 'desc' },
    }),
    prisma.monitor.count({ where: { userId } }),
  ]);

  return { monitors, total, page, limit };
}

export async function getById(monitorId: string, userId: string) {
  return findOwned(monitorId, userId);
}

export async function update(monitorId: string, userId: string, data: Partial<CreateMonitorDTO>) {
  await findOwned(monitorId, userId);

  // Only allow updating name, url, interval, method
  const allowedFields: Partial<CreateMonitorDTO> = {};
  if (data.name !== undefined) allowedFields.name = data.name;
  if (data.url !== undefined) allowedFields.url = data.url;
  if (data.method !== undefined) allowedFields.method = data.method;
  if (data.interval !== undefined) allowedFields.interval = data.interval;

  if (data.url === undefined && data.interval === undefined && data.method === undefined) return prisma.monitor.update({
    where: { id: monitorId }, data: allowedFields,
  });
  return prisma.$transaction(async tx => {
    const monitor = await tx.monitor.update({ where: { id: monitorId }, data: {
      ...allowedFields, configVersion: { increment: 1 },
    } });
    await cancelPending(tx, monitorId);
    return monitor;
  });
}

export async function remove(monitorId: string, userId: string) {
  await findOwned(monitorId, userId);
  await prisma.$transaction(async tx => {
    await tx.monitor.delete({ where: { id: monitorId } });
    await tx.pendingCheck.updateMany({ where: { monitorId, outcome: null },
      data: { outcome: 'CANCELLED', completedAt: new Date(), applicationState: 'SKIPPED' } });
    await tx.pendingCheck.updateMany({ where: { monitorId, applicationState: 'PENDING' },
      data: { applicationState: 'SKIPPED' } });
    await tx.$executeRaw`
      DELETE FROM "PendingAlert" WHERE payload->>'monitorId' = ${monitorId} AND "publishedAt" IS NULL
    `;
  });
}

export async function pause(monitorId: string, userId: string) {
  await findOwned(monitorId, userId);
  return prisma.$transaction(async tx => {
    const monitor = await tx.monitor.update({
      where: { id: monitorId }, data: { active: false, status: MonitorStatus.PAUSED, configVersion: { increment: 1 } },
    });
    await cancelPending(tx, monitorId);
    return monitor;
  });
}

export async function resume(monitorId: string, userId: string) {
  await findOwned(monitorId, userId);
  return prisma.monitor.update({
    where: { id: monitorId },
    data: { active: true, status: MonitorStatus.PENDING, configVersion: { increment: 1 } },
  });
}


async function cancelPending(tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0], monitorId: string) {
  await tx.pendingCheck.updateMany({ where: { monitorId, applicationState: 'PENDING' },
    data: { applicationState: 'SKIPPED' } });
  await tx.$executeRaw`
    UPDATE "PendingCheck" SET outcome = 'CANCELLED', "completedAt" = NOW()
    WHERE "monitorId" = ${monitorId} AND "applicationState" = 'SKIPPED' AND outcome IS NULL
  `;
  await tx.check.updateMany({ where: { monitorId, applicationState: 'PENDING' },
    data: { applicationState: 'SKIPPED' } });
}
