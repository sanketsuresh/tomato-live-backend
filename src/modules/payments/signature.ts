import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppError } from '../../utils/errors';

export function createWebhookSignature(timestamp: number, rawBody: string, secret: string): string {
  const t = String(timestamp);
  const digest = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${digest}`;
}

export function verifyWebhookSignature(signature: string | undefined, rawBody: string, secret: string, nowSeconds = Math.floor(Date.now() / 1000)): void {
  const match = typeof signature === 'string' ? /^t=(\d+),v1=([a-fA-F0-9]+)$/.exec(signature) : null;
  if (!match) throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook signature is missing or malformed');
  const timestamp = Number(match[1]);
  if (!Number.isSafeInteger(timestamp) || Math.abs(nowSeconds - timestamp) > 300) {
    throw new AppError(401, 'WEBHOOK_EXPIRED', 'Webhook signature timestamp is outside the allowed window');
  }
  const expected = createHmac('sha256', secret).update(`${match[1]}.${rawBody}`).digest();
  const actual = Buffer.from(match[2], 'hex');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook signature is invalid');
  }
}
