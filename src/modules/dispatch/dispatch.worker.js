import { Worker } from 'bullmq';
import { createRedisClient } from '../../config/redis.js';
import { logger } from '../../config/logger.js';
import { DISPATCH_QUEUE_NAME } from './dispatch.queue.js';
import { dispatchOrder, expireOffer } from './dispatch.service.js';

export function startDispatchWorker() {
  const worker = new Worker(
    DISPATCH_QUEUE_NAME,
    async (job) => {
      if (job.name === 'dispatch') {
        return dispatchOrder(job.data.orderId);
      }
      if (job.name === 'expire') {
        return expireOffer(job.data.offerId, job.data.orderId);
      }
      logger.warn({ jobName: job.name }, 'Unknown dispatch job name');
      return null;
    },
    {
      connection: createRedisClient('dispatch-worker'),
      concurrency: 10,
    }
  );

  worker.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, jobName: job?.name, err }, 'Dispatch job failed');
  });

  return worker;
}
