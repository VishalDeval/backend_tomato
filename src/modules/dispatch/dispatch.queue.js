import { Queue } from 'bullmq';
import { createRedisClient } from '../../config/redis.js';

export const DISPATCH_QUEUE_NAME = 'dispatch';

export const dispatchQueue = new Queue(DISPATCH_QUEUE_NAME, {
  connection: createRedisClient('dispatch-queue'),
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: 'exponential', delay: 1000 },
    removeOnComplete: { count: 1000, age: 3600 },
    removeOnFail: { count: 500, age: 86400 },
  },
});

export async function enqueueDispatch(orderId, delayMs = 0) {
  const jobId =
    delayMs > 0 ? `dispatch-${orderId}-${Date.now()}` : `dispatch-${orderId}`;
  await dispatchQueue.add(
    'dispatch',
    { orderId },
    {
      jobId,
      // An expired offer must be able to enqueue the same order again.
      removeOnComplete: true,
      removeOnFail: true,
      delay: delayMs,
    }
  );
}

export async function enqueueOfferExpiry(offerId, orderId, delayMs = 30_000) {
  await dispatchQueue.add(
    'expire',
    { offerId, orderId },
    {
      jobId: `expire-${offerId}`,
      delay: delayMs,
    }
  );
}
