import { importPKCS8, SignJWT } from "jose";
import type { Env } from "./config";

interface Account {
  localId: string;
  email?: string;
  displayName?: string;
  createdAt?: string;
  lastLoginAt?: string;
}

async function directory(project: string, secret: string) {
  const { client_email, private_key } = JSON.parse(secret);
  const endpoint = "https://oauth2.googleapis.com/token";
  const assertion = await new SignJWT({ scope: "https://www.googleapis.com/auth/cloud-platform" })
    .setProtectedHeader({ alg: "RS256" }).setIssuer(client_email).setAudience(endpoint)
    .setIssuedAt().setExpirationTime("5m").sign(await importPKCS8(private_key, "RS256"));
  const auth = await fetch(endpoint, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
  });
  if (!auth.ok) throw new Error("Directory authentication failed");
  const { access_token } = await auth.json<{ access_token: string }>();
  const url = new URL(`https://identitytoolkit.googleapis.com/v1/projects/${project}/accounts:batchGet`);
  url.searchParams.set("maxResults", "1000");
  url.searchParams.set("fields", "nextPageToken,users(localId,email,displayName,createdAt,lastLoginAt)");
  const accounts = new Map<string, Account>();
  for (;;) {
    const response = await fetch(url, { headers: { Authorization: `Bearer ${access_token}` } });
    if (!response.ok) throw new Error("Directory unavailable");
    const page = await response.json<{ users?: Account[]; nextPageToken?: string }>();
    for (const user of page.users ?? []) accounts.set(user.localId, user);
    if (!page.nextPageToken) return accounts;
    url.searchParams.set("nextPageToken", page.nextPageToken);
  }
}

export async function metrics(env: Env, period: string) {
  const accounts = env.METRICS_SERVICE_ACCOUNT
    ? await directory(env.FIREBASE_PROJECT_ID, env.METRICS_SERVICE_ACCOUNT).catch(() => null)
    : null;
  const { results } = await env.DB.prepare(`
    WITH ids AS (SELECT uid FROM usage UNION SELECT uid FROM storage_usage)
    SELECT ids.uid, COALESCE(SUM(u.used),0) AS lifetime,
      SUM(CASE WHEN u.period = ?1 THEN u.used ELSE 0 END) AS requests,
      SUM(CASE WHEN u.period = ?1 THEN u.cost_usd ELSE 0 END) AS cost,
      COALESCE(s.used_bytes,0) AS bytes
    FROM ids LEFT JOIN usage u USING(uid) LEFT JOIN storage_usage s USING(uid)
    GROUP BY ids.uid, s.used_bytes
  `).bind(period).all<{ uid: string; lifetime: number; requests: number; cost: number; bytes: number }>();
  const usage = new Map(results.map(row => [row.uid, row]));
  const ids = new Set([...usage.keys(), ...(accounts?.keys() ?? [])]);
  return {
    period, registered: accounts?.size ?? null,
    users: Array.from(ids, uid => {
      const user = accounts?.get(uid);
      return {
        ...(usage.get(uid) ?? { uid, lifetime: 0, requests: 0, cost: 0, bytes: 0 }),
        name: user?.displayName, email: user?.email, joined: Number(user?.createdAt || 0),
        login: Number(user?.lastLoginAt || 0), historical: !!accounts && !user,
      };
    }),
  };
}
