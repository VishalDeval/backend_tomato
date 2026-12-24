import { pool } from '../../config/db.js';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';

export const DELAY_REASONS = [
  'PAYMENT_PENDING',
  'RESTAURANT_SLOW_ACCEPT',
  'KITCHEN_DELAY',
  'NO_RIDER_AVAILABLE',
  'SLOW_PICKUP',
  'SLOW_DELIVERY',
  'ON_TIME',
];

export function computeDelayReason(order, nowMs = Date.now()) {
  if (order.status === 'CANCELLED' || order.status === 'DELIVERED') {
    return 'ON_TIME';
  }
  if (order.payment_status === 'UNPAID') {
    return 'PAYMENT_PENDING';
  }
  const ageMin = (nowMs - new Date(order.updated_at).getTime()) / 60_000;

  if (order.status === 'PLACED') {
    return ageMin > 3 ? 'RESTAURANT_SLOW_ACCEPT' : 'ON_TIME';
  }
  if (order.status === 'ACCEPTED') {
    return ageMin > 15 ? 'KITCHEN_DELAY' : 'ON_TIME';
  }
  if (order.status === 'READY') {
    if (!order.rider_id) {
      return 'NO_RIDER_AVAILABLE';
    }
    return ageMin > 10 ? 'SLOW_PICKUP' : 'ON_TIME';
  }
  if (order.status === 'PICKED_UP') {
    return ageMin > 25 ? 'SLOW_DELIVERY' : 'ON_TIME';
  }
  return 'ON_TIME';
}

export async function listMyOrders(customerId) {
  const { rows } = await pool.query(
    `SELECT id, status, payment_status, total, rider_id, created_at, updated_at
     FROM orders
     WHERE customer_id = $1
     ORDER BY created_at DESC
     LIMIT 10`,
    [customerId]
  );
  return rows.map((o) => ({
    ...o,
    delay_reason: computeDelayReason(o),
  }));
}

export async function getCustomerOrder(customerId, orderId) {
  const { rows } = await pool.query(
    `SELECT id, status, payment_status, total, rider_id, items, created_at, updated_at
     FROM orders
     WHERE id = $1 AND customer_id = $2`,
    [orderId, customerId]
  );
  if (rows.length === 0) return null;
  const order = rows[0];
  return {
    ...order,
    delay_reason: computeDelayReason(order),
  };
}

export async function getOrderTimeline(customerId, orderId) {
  const { rows } = await pool.query(
    `SELECT e.from_status, e.to_status, e.meta, e.created_at
     FROM order_events e
     JOIN orders o ON o.id = e.order_id
     WHERE e.order_id = $1 AND o.customer_id = $2
     ORDER BY e.created_at ASC`,
    [orderId, customerId]
  );
  return rows;
}

const delayExplanations = {
  PAYMENT_PENDING: 'Payment confirmation is still pending.',
  RESTAURANT_SLOW_ACCEPT: 'The restaurant has not accepted your order within three minutes of payment.',
  KITCHEN_DELAY: 'The kitchen has been preparing your order for over 15 minutes.',
  NO_RIDER_AVAILABLE: 'Your order is ready and waiting for a rider.',
  SLOW_PICKUP: 'More than 10 minutes have passed since rider assignment.',
  SLOW_DELIVERY: 'More than 25 minutes have passed since pickup.',
  ON_TIME: 'No delay has been flagged.',
};

function buildTemplateAnswer({ order, orders }, intent) {
  if (order === null) return 'Order not found for your account.';
  const current = order ?? orders?.[0];
  if (!current) return 'You have no orders yet.';
  const status = `${order ? 'Order' : 'Your latest order'} ${current.id} is ${current.status}. Payment is ${current.payment_status}.`;
  const delay = `${delayExplanations[current.delay_reason]} (${current.delay_reason})`;
  return intent === 'DELAY' ? `${delay} ${status}` : `${status} ${delay}`;
}

// Only the question goes to the classifier. All factual text comes from scoped tools.
async function classifyQuestion(question) {
  if (!env.llmApiKey) return null;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const prompt = `Classify this delivery question as DELAY or STATUS. Return just the label. Question: ${question}`;
    const resp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(env.llmApiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
        }),
        signal: controller.signal,
      }
    );
    if (!resp.ok) return null;
    const json = await resp.json();
    const text = json?.candidates?.[0]?.content?.parts?.[0]?.text;
    return ['STATUS', 'DELAY'].includes(text?.trim()) ? text.trim() : null;
  } catch (err) {
    logger.warn({ err }, 'LLM call failed, falling back to template');
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

export async function askSupport({ customerId, question, orderId }) {
  let toolData;
  if (orderId) {
    const order = await getCustomerOrder(customerId, orderId);
    const timeline = order ? await getOrderTimeline(customerId, orderId) : [];
    toolData = { order, timeline };
  } else {
    const orders = await listMyOrders(customerId);
    toolData = { orders };
  }

  const hasOrder = toolData.order || toolData.orders?.length;
  const intent = hasOrder ? await classifyQuestion(question) : null;
  return {
    answer: buildTemplateAnswer(toolData, intent || (/late|delay/i.test(question) ? 'DELAY' : 'STATUS')),
    data: toolData,
  };
}

export async function getDelayStats() {
  const { rows } = await pool.query(
    `SELECT id, status, payment_status, rider_id, updated_at
     FROM orders
     WHERE status NOT IN ('DELIVERED', 'CANCELLED')`
  );

  const counts = Object.fromEntries(DELAY_REASONS.map((r) => [r, 0]));
  for (const row of rows) {
    const reason = computeDelayReason(row);
    counts[reason] = (counts[reason] || 0) + 1;
  }
  return { counts, total_active_orders: rows.length };
}
