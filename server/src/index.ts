import { env } from './config/env.js';
import { createApp } from './app.js';
import { createCacheProvider } from './cache/cacheProvider.js';
import { cacheGuard } from './cache/cacheGuard.js';
import { sseHub } from './realtime/sseHub.js';
import { checkDbHealth, pool } from './db/pool.js';
import { ensureEmailVerificationCodesTable } from './services/authService.js';
import { ensureProductTypeSchema, warmUpBloomFilter } from './services/catalogService.js';
import { ensureSiteSettingsTable } from './services/siteSettingsService.js';
import { ensureMarketingSchema } from './services/marketingService.js';
import {
  ensureAdminOrderNotificationsTable,
  ensureEmailNotificationsTable,
  ensureStockoutAlertTables,
  getEmailRuntimeStatus,
} from './services/emailService.js';
import { startOrderExpiryWorker, stopOrderExpiryWorker } from './workers/orderExpiryWorker.js';

async function bootstrap() {
  // 1. Initialize Cache Provider (Redis if REDIS_URL set, otherwise isomorphic LocalCacheProvider)
  const cacheProvider = await createCacheProvider();
  cacheGuard.setProvider(cacheProvider);
  await sseHub.initPubSub();

  // 2. Verify MySQL 8.0 connectivity & warm up Bloom Filter
  const dbHealth = await checkDbHealth();
  if (dbHealth.ok) {
    try {
      await ensureEmailNotificationsTable();
      await ensureStockoutAlertTables();
      await ensureAdminOrderNotificationsTable();
      await ensureEmailVerificationCodesTable();
      await ensureProductTypeSchema();
      await ensureSiteSettingsTable();
      await ensureMarketingSchema();
      const warmed = await warmUpBloomFilter();
      console.log(
        `[Boot] MySQL connected (${dbHealth.latencyMs}ms). Bloom Filter warmed: ${warmed.products} products, ${warmed.orders} orders.`
      );
      const emailStatus = getEmailRuntimeStatus();
      if (emailStatus.configured) {
        console.log(
          `[Boot] SMTP email ready (${emailStatus.host}:${emailStatus.port} -> ${emailStatus.fromEmail}).`
        );
      } else {
        console.log(
          `[Boot] SMTP email not configured yet (set SMTP_HOST / SMTP_USER / SMTP_PASS in .env to enable automatic order delivery emails).`
        );
      }
      startOrderExpiryWorker(5_000);
    } catch (err) {
      console.warn(
        '[Boot] MySQL connected, but tables may not be initialized yet. Run `pnpm run db:init` first:',
        err instanceof Error ? err.message : err
      );
    }
  } else {
    console.warn(
      `[Boot] MySQL not reachable (${dbHealth.error}). Check .env MYSQL_* settings and run \`pnpm run db:init\`.`
    );
  }

  const app = createApp();
  const server = app.listen(env.PORT, () => {
    console.log(`[Boot] KEYVAULT API running on http://127.0.0.1:${env.PORT}`);
  });

  const shutdown = async () => {
    console.log('\n[Shutdown] Closing server gracefully...');
    stopOrderExpiryWorker();
    server.close();
    await cacheProvider.close();
    await pool.end();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

bootstrap().catch((err) => {
  console.error('[Boot] Fatal startup error:', err);
  process.exit(1);
});
