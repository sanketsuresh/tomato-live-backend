import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { env } from '../../config/env';
import { AppError } from '../../utils/errors';
import { createWebhookSignature } from '../payments/signature';

const bodySchema = z.object({ order_id: z.uuid(), amount: z.number().finite().nonnegative() });

export async function demoRoutes(app: FastifyInstance): Promise<void> {
  app.post('/pay', { schema: {
    tags: ['demo'], summary: 'Send a signed demo payment through the real webhook',
    body: { type: 'object', required: ['order_id', 'amount'], properties: { order_id: { type: 'string', format: 'uuid' }, amount: { type: 'number', minimum: 0 } } },
  } }, async (request, reply) => {
    if (!env.ENABLE_EVAL_ACTORS) throw new AppError(404, 'NOT_FOUND', 'Not found');
    const body = bodySchema.parse(request.body);
    const timestamp = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({ id: `demo_${randomUUID()}`, type: 'payment.succeeded', data: body });
    const signature = createWebhookSignature(timestamp, rawBody, env.PAYMENT_WEBHOOK_SECRET);
    const webhookResponse = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': signature },
      payload: rawBody,
    });
    return reply.code(webhookResponse.statusCode).send(webhookResponse.json());
  });
}
