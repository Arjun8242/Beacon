import type { Prisma } from 'database';
import { CheckStatus, CONFIRM_DOWN_THRESHOLD, type AlertNotificationJob } from 'shared';

type IncidentParams = {
  monitorId: string;
  checkStatus: CheckStatus;
  failureReason: string | null;
  failureCount: number;
};

// The caller holds the monitor lock and commits the returned alert with the result.
export async function detectIncident(tx: Prisma.TransactionClient, params: IncidentParams): Promise<AlertNotificationJob | null> {
  const { monitorId, checkStatus, failureReason, failureCount } = params;
  if (checkStatus !== CheckStatus.UP && failureCount < CONFIRM_DOWN_THRESHOLD) return null;

  const open = await tx.incident.findFirst({
    where: { monitorId, resolvedAt: null }, include: { monitor: true },
  });
  if (checkStatus === CheckStatus.UP) {
    if (!open) return null;
    const resolvedAt = new Date();
    await tx.incident.update({
      where: { id: open.id },
      data: { resolvedAt, durationSeconds: Math.max(0, Math.floor((resolvedAt.getTime() - open.startedAt.getTime()) / 1000)) },
    });
    return {
      incidentId: open.id, monitorId, monitorName: open.monitor.name, url: open.monitor.url,
      eventType: 'RESOLVED', startedAt: open.startedAt, resolvedAt,
    };
  }
  if (open) return null;
  const incident = await tx.incident.create({
    data: { monitorId, failureReason }, include: { monitor: true },
  });
  return {
    incidentId: incident.id, monitorId, monitorName: incident.monitor.name, url: incident.monitor.url,
    eventType: 'OPEN', startedAt: incident.startedAt,
  };
}
