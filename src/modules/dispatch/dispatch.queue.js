import { Queue } from 'bullmq';
import { createRedisClient } from '../../config/redis.js';

export const DISPATCH_QUEUE_NAME = 'dispatch';

export const dispatchQueue = new Queue(DISPATCH_QUEUE_NAME, {
  connection: createRedisClient('dispatch-queue'),
  defaultJobOptions: {
    removeOnComplete: true,
    removeOnFail: 200,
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
