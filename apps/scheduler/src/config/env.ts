import { config } from 'dotenv';
import { z } from 'zod';

config();

const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().default('redis://localhost:6379'),
  SCHEDULER_INTERVAL_MS: z.coerce.number().int().positive().max(2147483647).default(5000),
  OUTBOX_BATCH_SIZE: z.coerce.number().int().positive().max(1000).default(100),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('Invalid environment variables:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;
