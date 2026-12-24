import { defineConfig } from 'vitest/config';

import 'dotenv/config';

// Location tests clear both GEO keys. Never use a deployment as the default target.
for (const key of ['DATABASE_URL', 'REDIS_URL']) {
  if (process.env[key] && !['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env[key]).hostname)) {
    throw new Error('Use isolated local DATABASE_URL and REDIS_URL for integration tests.');
  }
}
process.env.LLM_API_KEY = '';

export default defineConfig({
  test: {
    fileParallelism: false,
  },
});
