import { metrics } from "./metrics";
import { handleRequest } from "./app";
import { createFirebaseVerifier } from "./auth";
import { D1BackupStore } from "./backups";
import { D1CasBlobStore } from "./backupsV2";
import { runScheduledBackups } from "./backupCron";
import { BurstLimiter } from "./burst";
import { loadConfig, type Env } from "./config";
import { getLlmAnalytics } from "./llm-analytics";
import { D1QuotaStore } from "./quota";
import { D1StorageStore } from "./storage";

export type { Env } from "./config";

// Isolate-scoped so the limiter state survives across requests handled by this isolate.
const burst = new BurstLimiter(5, 10, 60_000);

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const config = loadConfig(env);
    return handleRequest(req, {
      config,
      ownerEmailHash: env.METRICS_OWNER_EMAIL_SHA256,
      metrics: period => metrics(env, period),
      verifyToken: createFirebaseVerifier(config.firebaseProjectId),
      quota: new D1QuotaStore(env.DB),
      upstream: {
        apiKey: env.OPENROUTER_API_KEY ?? "",
        appUrl: config.appUrl,
        fetch: (input, init) => fetch(input, init),
      },
      ...(env.FILES ? { files: { bucket: env.FILES, storage: new D1StorageStore(env.DB) } } : {}),
      ...(env.FILES ? { backups: { bucket: env.FILES, store: new D1BackupStore(env.DB), blobStore: new D1CasBlobStore(env.DB) } } : {}),
      burst,
      analytics: getLlmAnalytics(env),
      waitUntil: (p) => ctx.waitUntil(p),
      log: (entry) => console.log(JSON.stringify(entry)),
    });
  },
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    if (!env.FILES) return;
    const config = loadConfig(env);
    ctx.waitUntil(
      runScheduledBackups({
        db: env.DB,
        bucket: env.FILES,
        store: new D1BackupStore(env.DB),
        blobStore: new D1CasBlobStore(env.DB),
        projectId: config.firebaseProjectId,
        serviceAccountJson: env.BACKUP_SERVICE_ACCOUNT,
        log: (entry) => console.log(JSON.stringify(entry)),
      }),
    );
  },
} satisfies ExportedHandler<Env>;
