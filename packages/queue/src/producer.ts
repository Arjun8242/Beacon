import { Queue } from 'bullmq';
import { redisConnection } from './redis';
import { QUEUE_NAMES } from './constants';
import { MonitorCheckJob, AlertNotificationJob } from 'shared';

export const monitorQueue = new Queue<MonitorCheckJob>(QUEUE_NAMES.MONITOR_CHECKS, {
  connection: redisConnection,
  defaultJobOptions: {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 1000,
    },
    removeOnComplete: true,
    removeOnFail: true,
  },
});

export const alertQueue = new Queue<AlertNotificationJob>(QUEUE_NAMES.ALERT_NOTIFICATIONS, {
  connection: redisConnection,
  defaultJobOptions: {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 1000,
    },
    removeOnComplete: true,
    removeOnFail: true,
  },
});

export async function addCheckJob(payload: MonitorCheckJob) {
  return monitorQueue.add('check', payload, {
    jobId: payload.checkId ?? payload.monitorId,
  });
}

export async function addCheckJobsBulk(payloads: MonitorCheckJob[]) {
  const jobs = payloads.map((payload) => ({
    name: 'check',
    data: payload,
    opts: {
      jobId: payload.checkId ?? payload.monitorId,
    },
  }));
  return monitorQueue.addBulk(jobs);
}

export async function addAlertNotificationJob(payload: AlertNotificationJob) {
  return alertQueue.add('alert', payload);
}

