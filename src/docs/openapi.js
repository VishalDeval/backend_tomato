import { env } from '../config/env.js';
import { OpenAPIRegistry, OpenApiGeneratorV3, extendZodWithOpenApi } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';

extendZodWithOpenApi(z);

const registry = new OpenAPIRegistry();

const bearerAuth = registry.registerComponent('securitySchemes', 'bearerAuth', {
  type: 'http',
  scheme: 'bearer',
  bearerFormat: 'JWT',
});

const ErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.record(z.string(), z.any()),
  }),
});

const OrderSchema = z.object({
  id: z.string().uuid(),
  customer_id: z.string().uuid(),
  restaurant_id: z.string().uuid(),
  rider_id: z.string().uuid().nullable(),
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  items: z.array(z.object({ name: z.string(), qty: z.number().int(), price: z.number().int() })),
  total: z.number().int(),
  drop_lat: z.number(),
  drop_lng: z.number(),
  payment_status: z.enum(['UNPAID', 'PAID']),
  route: z.object({ stops: z.array(z.string().uuid()).length(2), stop: z.number().int() }).optional(),
});

// Health
registry.registerPath({
  method: 'get', path: '/api/restaurants', summary: 'List restaurant names and ordering UUIDs for customers',
  security: [{ [bearerAuth.name]: [] }],
  responses: {
    200: { description: 'All restaurants by name', content: {
      'application/json': { schema: z.object({
        restaurants: z.array(z.object({ id: z.string().uuid(), name: z.string() })),
      }) },
    } },
    401: { description: 'Sign in required' },
    403: { description: 'Customer role required' },
  },
});

registry.registerPath({
  method: 'get',
  path: '/health',
  summary: 'Health check',
  responses: { 200: { description: 'OK' }, 503: { description: 'Service unavailable' } },
});

// Auth
registry.registerPath({
  method: 'post',
  path: '/api/auth/register',
  summary: 'Register a user (customer, restaurant, or rider)',
  request: {
    body: {
      content: {
        'application/json': {
          schema: z.object({
            name: z.string(),
            email: z.string().email(),
            password: z.string().min(env.signupPasswordMin).describe('Maximum 72 UTF-8 bytes'),
            role: z.enum(['customer', 'restaurant', 'rider']),
            lat: z.number().optional(),
            lng: z.number().optional(),
            capacity: z.number().int().optional(),
          }),
        },
      },
    },
  },
  responses: { 201: { description: 'User created with JWT' } },
});

registry.registerPath({
  method: 'post',
  path: '/api/auth/login',
  summary: 'Login and obtain JWT',
  request: {
    body: {
      content: {
        'application/json': {
          schema: z.object({ email: z.string().email(), password: z.string() }),
        },
      },
    },
  },
  responses: { 200: { description: 'JWT token' }, 401: { description: 'Invalid credentials' } },
});

registry.registerPath({
  method: 'get',
  path: '/api/auth/me',
  summary: 'Get current authenticated user',
  security: [{ [bearerAuth.name]: [] }],
  responses: { 200: { description: 'Current user' } },
});

// Eval
registry.registerPath({
  method: 'post',
  path: '/api/eval/actors',
  summary: 'Create evaluation actors with tokens (when ENABLE_EVAL=true)',
  request: {
    body: {
      content: {
        'application/json': {
          schema: z.object({
            riders: z.number().int(),
            restaurants: z.number().int(),
            customers: z.number().int(),
            near: z.object({ lat: z.number(), lng: z.number() }),
            rider_capacity: z.number().int().optional(),
          }),
        },
      },
    },
  },
  responses: { 201: { description: 'Created actors and tokens', content: {
    'application/json': { schema: z.object({
      riders: z.array(z.object({ id: z.string().uuid(), token: z.string(), capacity: z.number().int() })),
      restaurants: z.array(z.object({ id: z.string().uuid(), token: z.string() })),
      customers: z.array(z.object({ id: z.string().uuid(), token: z.string() })),
    }) },
  } } },
});

registry.registerPath({
  method: 'get', path: '/ready', summary: 'Check database and queue readiness',
  responses: { 200: { description: 'Ready' }, 503: { description: 'Unavailable' } },
});

registry.registerPath({
  method: 'post', path: '/api/payments/mock', summary: 'Simulate payment by signed webhook for your own placed order. No money moves.',
  security: [{ [bearerAuth.name]: [] }],
  request: { body: { required: true, content: { 'application/json': { schema: z.object({ order_id: z.string().uuid() }).strict() } } } },
  responses: {
    200: { description: 'Payment confirmed', content: { 'application/json': { schema: z.object({
      order_id: z.string().uuid(), payment_status: z.literal('PAID'), duplicate: z.boolean(),
    }) } } },
    404: { description: 'Order missing or owned by another customer' },
    409: { description: 'Order cannot be paid' },
  },
});

registry.registerPath({
  method: 'post', path: '/api/eval/pay', summary: 'Simulate payment for your own order in evaluation mode',
  security: [{ [bearerAuth.name]: [] }],
  request: { body: { content: { 'application/json': { schema: z.object({ order_id: z.string().uuid() }) } } } },
  responses: { 200: { description: 'Payment confirmed' } },
});

registry.registerPath({
  method: 'get', path: '/api/orders', summary: 'List orders visible to the current account',
  security: [{ [bearerAuth.name]: [] }],
  request: { query: z.object({ limit: z.number().int().positive().optional() }) },
  responses: { 200: { description: 'Recent orders' } },
});

registry.registerPath({
  method: 'get', path: '/api/orders/active',
  summary: 'List all READY and PICKED_UP orders assigned to the signed-in rider',
  security: [{ [bearerAuth.name]: [] }],
  responses: {
    200: { description: 'Active deliveries', content: {
      'application/json': { schema: z.object({
        orders: z.array(OrderSchema),
        location: z.object({ lat: z.number(), lng: z.number() }).nullable(),
      }) },
    } },
    403: { description: 'Rider role required' },
  },
});

// Orders
registry.registerPath({
  method: 'post',
  path: '/api/orders',
  summary: 'Create order (idempotent via Idempotency-Key)',
  security: [{ [bearerAuth.name]: [] }],
  request: {
    headers: z.object({ 'Idempotency-Key': z.string() }),
    body: {
      content: {
        'application/json': {
          schema: z.object({
            restaurant_id: z.string().uuid(),
            items: z.array(z.object({ name: z.string(), qty: z.number().int(), price: z.number().int() })),
            drop: z.object({ lat: z.number(), lng: z.number() }),
          }),
        },
      },
    },
  },
  responses: {
    201: { description: 'Order created', content: { 'application/json': { schema: OrderSchema } } },
    200: { description: 'Idempotent replay', content: { 'application/json': { schema: OrderSchema } } },
    422: { description: 'Idempotency mismatch', content: { 'application/json': { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/orders/{id}',
  summary: 'Get order details',
  security: [{ [bearerAuth.name]: [] }],
  request: { params: z.object({ id: z.string().uuid() }) },
  responses: { 200: { description: 'Order', content: { 'application/json': { schema: OrderSchema } } } },
});

registry.registerPath({
  method: 'post',
  path: '/api/orders/{id}/status',
  summary: 'Transition order status',
  security: [{ [bearerAuth.name]: [] }],
  request: {
    params: z.object({ id: z.string().uuid() }),
    body: {
      content: {
        'application/json': {
          schema: z.object({
            status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
          }),
        },
      },
    },
  },
  responses: {
    200: { description: 'Updated order', content: { 'application/json': { schema: OrderSchema } } },
    409: { description: 'Illegal transition', content: { 'application/json': { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/orders/{id}/track',
  summary: 'Live SSE order tracking stream (status, location, eta)',
  security: [{ [bearerAuth.name]: [] }],
  request: {
    params: z.object({ id: z.string().uuid() }),
    query: z.object({ token: z.string().optional() }),
  },
  responses: { 200: { description: 'text/event-stream' } },
});

// Payments
registry.registerPath({
  method: 'post',
  path: '/api/payments/webhook',
  summary: 'Signed payment webhook',
  request: {
    headers: z.object({ 'X-Signature': z.string() }),
    body: {
      content: {
        'application/json': {
          schema: z.object({
            id: z.string(),
            type: z.literal('payment.succeeded'),
            data: z.object({ order_id: z.string().uuid(), amount: z.number().int() }),
          }),
        },
      },
    },
  },
  responses: { 200: { description: 'Processed or duplicate' }, 401: { description: 'Bad signature' }, 422: { description: 'Amount mismatch' } },
});

// Riders
registry.registerPath({
  method: 'post',
  path: '/api/riders/{id}/location',
  summary: 'Update rider location in Redis GEO store',
  security: [{ [bearerAuth.name]: [] }],
  request: {
    params: z.object({ id: z.string().uuid() }),
    body: { content: { 'application/json': { schema: z.object({ lat: z.number(), lng: z.number() }) } } },
  },
  responses: { 200: { description: 'Location updated' } },
});

registry.registerPath({
  method: 'get',
  path: '/api/riders/{id}/offers',
  summary: 'List pending unexpired offers for rider',
  security: [{ [bearerAuth.name]: [] }],
  request: { params: z.object({ id: z.string().uuid() }) },
  responses: { 200: { description: 'Pending offers', content: {
    'application/json': { schema: z.object({
      offers: z.array(z.object({ offer_id: z.string().uuid(), order_id: z.string().uuid() })),
    }) },
  } } },
});

registry.registerPath({
  method: 'post',
  path: '/api/riders/{id}/offers/{offerId}/accept',
  summary: 'Atomically accept a dispatch offer',
  security: [{ [bearerAuth.name]: [] }],
  request: { params: z.object({ id: z.string().uuid(), offerId: z.string().uuid() }) },
  responses: { 200: { description: 'Offer accepted' }, 409: { description: 'Offer conflict' } },
});

// Support & Ops
registry.registerPath({
  method: 'post',
  path: '/api/support/ask',
  summary: 'Ask AI customer support (tool-backed)',
  security: [{ [bearerAuth.name]: [] }],
  request: {
    body: {
      content: {
        'application/json': {
          schema: z.object({ question: z.string(), order_id: z.string().uuid().optional() }),
        },
      },
    },
  },
  responses: { 200: { description: 'Support answer' } },
});

registry.registerPath({
  method: 'get',
  path: '/api/ops/delays',
  summary: 'Admin delay reason counts',
  security: [{ [bearerAuth.name]: [] }],
  responses: { 200: { description: 'Delay counts' } },
});

export function buildOpenApiSpec() {
  const generator = new OpenApiGeneratorV3(registry.definitions);
  return generator.generateDocument({
    openapi: '3.0.0',
    info: {
      title: 'Tomato Dispatch Backend API',
      version: '1.0.0',
      description: 'Food delivery order lifecycle, async dispatch, SSE tracking, and AI support.',
    },
    servers: [{ url: '/' }],
  });
}
