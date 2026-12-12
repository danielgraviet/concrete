import { handleRequest } from "./app";
import { createFirebaseVerifier } from "./auth";
import { BurstLimiter } from "./burst";
import { loadConfig, hasVaultAccess, type Env } from "./config";
import { getAccessToken } from "./googleauth";
import { FirestoreClient } from "./firestore";
import { NotesRepo } from "./repo";

export type { Env } from "./config";

// Isolate-scoped so limiter state survives across requests handled by this isolate.
const burst = new BurstLimiter(3, 30, 60_000);

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const config = loadConfig(env);
    const openRepo = (uid: string): NotesRepo => {
      const needsToken = config.serviceAccount !== null && hasVaultAccess(config);
      const client = new FirestoreClient({
        projectId: config.firebaseProjectId,
        apiBase: config.firestoreApiBase,
        ...(needsToken ? { getAccessToken: () => getAccessToken(config.serviceAccount!) } : {}),
      });
      return new NotesRepo(client, uid);
    };
    return handleRequest(req, {
      config,
      verifyToken: createFirebaseVerifier(config.firebaseProjectId),
      openRepo,
      burst,
      log: (entry) => console.log(JSON.stringify(entry)),
    });
  },
} satisfies ExportedHandler<Env>;
