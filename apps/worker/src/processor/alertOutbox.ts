import { prisma } from 'database';
import { alertQueue } from 'queue';
import { AlertNotificationJobSchema } from 'shared';

let draining = false;

export async function drainPendingAlerts(): Promise<void> {
  if (draining) return;
  draining = true;
  try {
    const alerts = await prisma.pendingAlert.findMany({
      where: { publishedAt: null }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 100,
    });
    for (const alert of alerts) {
      await alertQueue.add('alert', AlertNotificationJobSchema.parse(alert.payload), {
        jobId: alert.id,
        // Retain the job so a crash before publication acknowledgement cannot enqueue it twice.
        removeOnComplete: false, removeOnFail: false,
      });
      await prisma.pendingAlert.update({ where: { id: alert.id }, data: { publishedAt: new Date() } });
    }
  } finally {
    draining = false;
  }
}
