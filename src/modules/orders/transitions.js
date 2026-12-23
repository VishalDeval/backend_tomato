import { AppError } from '../../middleware/errors.js';

export const TRANSITIONS = {
  PLACED: {
    ACCEPTED: {
      roles: ['restaurant'],
      check: (order) => {
        if (order.payment_status !== 'PAID') {
          return 'Order must be PAID before restaurant can accept';
        }
        return null;
      },
    },
    CANCELLED: {
      roles: ['customer', 'restaurant'],
    },
  },
  ACCEPTED: {
    READY: {
      roles: ['restaurant'],
    },
    CANCELLED: {
      roles: ['restaurant', 'admin'],
    },
  },
  READY: {
    PICKED_UP: {
      roles: ['rider'],
      check: (order, actor) => {
        if (order.rider_id !== actor.id) {
          return 'Only the assigned rider can pick up this order';
        }
        return null;
      },
    },
    CANCELLED: {
      roles: ['admin'],
    },
  },
  PICKED_UP: {
    DELIVERED: {
      roles: ['rider'],
      check: (order, actor) => {
        if (order.rider_id !== actor.id) {
          return 'Only the assigned rider can deliver this order';
        }
        return null;
      },
    },
  },
  DELIVERED: {},
  CANCELLED: {},
};

export function assertOrderOwnership(order, user) {
  if (user.role === 'admin') return;
  if (user.role === 'customer' && order.customer_id === user.id) return;
  if (user.role === 'restaurant' && order.restaurant_id === user.id) return;
  if (user.role === 'rider' && order.rider_id === user.id) return;
  throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
}

export function validateTransition(order, toStatus, actor) {
  const fromTransitions = TRANSITIONS[order.status] || {};
  const rule = fromTransitions[toStatus];

  if (!rule) {
    throw new AppError(
      409,
      'ILLEGAL_TRANSITION',
      `Cannot transition order from ${order.status} to ${toStatus}`
    );
  }

  if (!rule.roles.includes(actor.role)) {
    throw new AppError(
      403,
      'FORBIDDEN',
      `Role '${actor.role}' cannot transition order from ${order.status} to ${toStatus}`
    );
  }

  if (rule.check) {
    const reason = rule.check(order, actor);
    if (reason) {
      throw new AppError(409, 'ILLEGAL_TRANSITION', reason);
    }
  }
}
