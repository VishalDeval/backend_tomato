import { Worker } from 'bullmq';
import { createRedisClient, redis } from '../../config/redis.js';
import { logger } from '../../config/logger.js';
import { DISPATCH_QUEUE_NAME, enqueueDispatch } from './dispatch.queue.js';
import { dispatchOrder, dispatchWaitingOrders, expireOffer } from './dispatch.service.js';

export function startDispatchWorker() {
  const worker = new Worker(
    DISPATCH_QUEUE_NAME,
    async (job) => {
      if (job.name === 'sweep') return dispatchWaitingOrders();
      if (job.name === 'retry') return enqueueDispatch(job.data.orderId);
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

  worker.on('error', err => logger.error({ err }, 'Worker error'));
  const heartbeat = async () => {
    if (!worker.isRunning() || redis.status !== 'ready') return;
    try {
      await redis.set('dispatch:heartbeat', '1', 'EX', 30);
    } catch (err) {
      logger.warn({ err }, 'Worker heartbeat failed');
    }
  };
  worker.on('ready', heartbeat);
  const timer = setInterval(heartbeat, 10000);
  timer.unref();
  worker.once('closed', () => clearInterval(timer));
  worker.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, jobName: job?.name, err }, 'Dispatch job failed');
  });

  return worker;
}
