import { getOrderTrackingSnapshot } from '../tracking/tracking.service.js';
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
     ORDER BY e.id ASC`,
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

const intents = ['STATUS', 'DELAY', 'PAYMENT', 'ETA', 'ITEMS', 'HISTORY', 'LIST', 'OTHER'];

function localIntent(question) {
  if (/\b(late|delay\w*|slow|taking so long)\b/i.test(question)) return 'DELAY';
  if (/\b(eta|arriv\w*|how long|when|time left)\b/i.test(question)) return 'ETA';
  if (/\b(pay\w*|paid|total|cost|price|amount|how much)\b/i.test(question)) return 'PAYMENT';
  if (/\b(items?|what did i order|what's in)\b/i.test(question)) return 'ITEMS';
  if (/\b(orders|list)\b/i.test(question)) return 'LIST';
  if (/\b(history|timeline|steps)\b/i.test(question)) return 'HISTORY';
  return 'STATUS';
}

// Gemini selects a supported question type. Never insert generated prose into the answer.
async function classifyQuestion(question) {
  if (!env.llmApiKey) return null;
  try {
    const prompt = [
      'Classify a food delivery support question. Return exactly one label.',
      'STATUS for whereabouts or rider assignment, DELAY for lateness, PAYMENT for amount or payment,',
      'ETA for arrival estimates, ITEMS for contents, HISTORY for a single order timeline,',
      'LIST for recent orders, OTHER for unrelated requests.',
      JSON.stringify(question.replace(/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/gi, '[order]')),
    ].join('\n');
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${env.llmModel}:generateContent`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.llmApiKey },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0 },
        }),
        signal: AbortSignal.timeout(8000),
      }
    );
    if (!response.ok) {
      logger.warn({ status: response.status, model: env.llmModel }, 'Support classifier unavailable');
      return null;
    }
    const json = await response.json();
    const text = json?.candidates?.[0]?.content?.parts?.findLast(p => !p.thought)?.text;
    const label = text?.trim().toUpperCase();
    if (intents.includes(label)) return label;
    logger.warn({ model: env.llmModel }, 'Unsupported classification received');
  } catch (err) {
    logger.warn({ reason: err.name }, 'Support classifier failed');
  }
  return null;
}

function orderSummary(order) {
  const descriptions = {
    PLACED: order.payment_status === 'PAID' ? 'Waiting for the restaurant to accept it.' : 'Waiting for payment confirmation.',
    ACCEPTED: 'The restaurant is preparing your food.',
    READY: order.rider_id ? 'Your food is ready. A rider has accepted the pickup.' : 'Your food is ready and waiting for a rider.',
    PICKED_UP: 'Your rider has picked up the food and is on the way.',
    DELIVERED: 'Your delivery is complete.',
    CANCELLED: 'This order was cancelled.',
  };
  return `Order ${order.id} is ${order.status}. ${descriptions[order.status]}`;
}

async function buildAnswer(customerId, data, intent) {
  const current = data.order ?? data.orders[0];
  const summary = orderSummary(current);
  const finished = ['DELIVERED', 'CANCELLED'].includes(current.status);
  const delay = `${delayExplanations[current.delay_reason]} (${current.delay_reason})`;
  switch (intent) {
    case 'LIST': {
      data.orders ??= await listMyOrders(customerId);
      return data.orders.map(o => `${o.id} · ${o.status} · ₹${(o.total / 100).toFixed(2)}`).join('\n');
    }
    case 'HISTORY': {
      data.timeline ??= await getOrderTimeline(customerId, current.id);
      const steps = data.timeline.filter(e => e.to_status !== e.from_status).map(e => e.to_status);
      return [summary, steps.join(' → ')].join('\n');
    }
    case 'ITEMS': {
      const details = data.order ?? await getCustomerOrder(customerId, current.id);
      if (!details) return 'Order not found for your account.';
      return `Order ${details.id} includes ${details.items.map(i => i.qty + ' × ' + i.name).join(', ')}. Total ₹${(details.total / 100).toFixed(2)}.`;
    }
    case 'PAYMENT':
      return `Payment for order ${current.id} is ${current.payment_status}. The order total is ₹${(current.total / 100).toFixed(2)}.`;
    case 'ETA': {
      if (finished) return summary;
      if (!current.rider_id) return `${summary} A rider-based arrival estimate is not available yet.`;
      const snapshot = await getOrderTrackingSnapshot(current.id);
      if (!snapshot || snapshot.order.customer_id !== customerId) return 'Order not found for your account.';
      if (!['READY', 'PICKED_UP'].includes(snapshot.order.status)) return orderSummary(snapshot.order);
      if (!snapshot.riderLoc) return `${orderSummary(snapshot.order)} Waiting for a fresh rider location to estimate arrival.`;
      const minutes = Math.ceil(snapshot.etaSeconds / 60);
      return `${orderSummary(snapshot.order)} Estimated arrival in ${minutes || 'under one'} minute${minutes <= 1 ? '' : 's'}.`;
    }
    case 'OTHER':
      return 'I can help with order status, delays, arrival time, items, payment, and recent orders.';
    case 'DELAY':
      return finished ? summary : `${delay} Order ${current.id} is ${current.status}.`;
    default:
      return finished ? summary : `${summary} Payment is ${current.payment_status}. (${current.delay_reason})`;
  }
}

export async function askSupport({ customerId, question, orderId }) {
  const data = {};
  if (orderId) {
    data.order = await getCustomerOrder(customerId, orderId);
    if (!data.order) return { answer: 'Order not found for your account.', data: { order: null, timeline: [] }, source: 'lookup' };
    data.timeline = await getOrderTimeline(customerId, orderId);
  } else {
    data.orders = await listMyOrders(customerId);
    if (!data.orders.length) return { answer: 'You have no orders yet.', data, source: 'lookup' };
  }

  const label = await classifyQuestion(question);
  const intent = label ?? localIntent(question);
  return {
    answer: await buildAnswer(customerId, data, intent),
    source: label ? 'gemini' : 'fallback',
    intent,
    data,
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
