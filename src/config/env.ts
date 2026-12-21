import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().url().default('postgresql://postgres:postgres@localhost:5432/tomato'),
  REDIS_URL: z.string().url().default('redis://localhost:6379'),
  JWT_SECRET: z.string().min(1).default('change_me_dev_secret'),
  PAYMENT_WEBHOOK_SECRET: z.string().min(1).default('whsec_aiopen_r2_test'),
  ENABLE_EVAL_ACTORS: z.string().default('true').transform((v) => v.toLowerCase() === 'true'),
  OPENAI_API_KEY: z.string().default(''),
  OPENAI_MODEL: z.string().default('gpt-4o-mini'),
});

const result = schema.safeParse(process.env);
if (!result.success) throw new Error(`Invalid environment: ${z.prettifyError(result.error)}`);
export const env = result.data;
export type Env = typeof env;
