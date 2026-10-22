import { config } from 'dotenv';
import { resolve } from 'path';
import { z } from 'zod';

config();
try {
  config({ path: resolve(__dirname, '../../../.env') });
} catch (_) {
  // Ignore if path not found
}

const rawSender =
  process.env.SENDER_ADDRESS ||
  process.env.RESEND_FROM_EMAIL ||
  process.env.EMAIL_FROM ||
  'Beacon <alerts@mail.arjunbuilds.me>';

const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().default('redis://localhost:6379'),
  RESEND_API_KEY: z.string().default('re_placeholder'),
  SENDER_ADDRESS: z.string().default('Beacon <alerts@mail.arjunbuilds.me>'),
});

const parsed = envSchema.safeParse({
  ...process.env,
  SENDER_ADDRESS: rawSender,
});

if (!parsed.success) {
  console.error('Invalid environment variables:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;

if (env.RESEND_API_KEY === 're_placeholder') {
  console.warn(
    JSON.stringify({
      event: 'notifier_warning',
      warning:
        'RESEND_API_KEY is not set or using placeholder. Emails will fail to send until RESEND_API_KEY is provided in the environment.',
    })
  );
}

