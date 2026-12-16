import { prisma } from 'database';
import { CheckStatus, FailureReason } from 'shared';

type PersistParams = {
  monitorId: string;
  checkStatus: CheckStatus;
  statusCode: number | null;
  responseTime: number;
  error: string | null;
  failureReason: FailureReason | null;
};

export async function persistResult(params: PersistParams) {
  const { monitorId, checkStatus, statusCode, responseTime, error, failureReason } = params;

  await prisma.$transaction(async tx => {
    const check = await tx.check.create({
      data: {
        monitorId,
        status: checkStatus,
        statusCode,
        responseTime,
        error,
        failureReason,
      },
    });

    await tx.monitor.update({
      where: { id: monitorId },
      data: { status: checkStatus, lastCheckedAt: check.checkedAt, latestResponseTime: responseTime },
    });
  });
}
