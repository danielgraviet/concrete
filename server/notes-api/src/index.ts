import { handleRequest } from "./app";
import { createFirebaseVerifier, createUnifiedVerifier } from "./auth";
import { BurstLimiter } from "./burst";
import { loadConfig, hasVaultAccess, type Env } from "./config";
import { getAccessToken } from "./googleauth";
import { FirestoreClient } from "./firestore";
import { NotesRepo } from "./repo";
import { FirestoreTokenStore } from "./tokens";
import { createOAuthAccessVerifier, FirestoreOAuthStore } from "./oauth";
import { getMcpAnalytics } from "./mcp-analytics";

export type { Env } from "./config";

// Isolate-scoped so limiter state survives across requests handled by this isolate.
const burst = new BurstLimiter(3, 30, 60_000);

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const config = loadConfig(env);
    const makeFirestore = (): FirestoreClient => {
      const needsToken = config.serviceAccount !== null && hasVaultAccess(config);
      return new FirestoreClient({
        projectId: config.firebaseProjectId,
        apiBase: config.firestoreApiBase,
        ...(needsToken ? { getAccessToken: () => getAccessToken(config.serviceAccount!) } : {}),
      });
    };
    const firestore = hasVaultAccess(config) ? makeFirestore() : null;
    const tokenStore = firestore ? new FirestoreTokenStore(firestore) : undefined;
    const oauthStore = firestore ? new FirestoreOAuthStore(firestore) : undefined;
    const verifyFirebase = createFirebaseVerifier(config.firebaseProjectId);
    const verifyToken = createUnifiedVerifier({
      verifyFirebase,
      verifyPat: tokenStore ? (t) => tokenStore.verify(t) : undefined,
      verifyOAuth: oauthStore ? createOAuthAccessVerifier(oauthStore) : undefined,
    });
    const openRepo = (uid: string): NotesRepo => new NotesRepo(firestore ?? makeFirestore(), uid);

    const mcpAnalytics = getMcpAnalytics(env);

    const res = await handleRequest(req, {
      config,
      verifyToken,
      verifyFirebase,
      openRepo,
      tokenStore,
      oauthStore,
      // The Worker and web app roll out independently. Never send consent
      // parameters to a deployment that would serve the ordinary app shell.
      supportsConsent: async url => {
        const response = await fetch(url, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(3000) });
        return response.ok && response.headers.get("x-concrete-consent") === "1";
      },
      burst,
      mcpAnalytics,
      log: (entry) => console.log(JSON.stringify(entry)),
    });
    // Deliver queued MCP analytics events after the response is sent; never fail the request.
    if (mcpAnalytics) ctx.waitUntil(mcpAnalytics.flush().catch(() => {}));
    return res;
  },
} satisfies ExportedHandler<Env>;
