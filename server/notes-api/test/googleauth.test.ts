import { afterEach, describe, expect, it } from "vitest";
import { exportPKCS8, generateKeyPair } from "jose";
import {
  clearGoogleAuthCache,
  getAccessToken,
  GoogleAuthError,
  parseServiceAccount,
  type ServiceAccount,
} from "../src/googleauth";

const PRIVATE_KEY_PEM = await exportPKCS8(
  (await generateKeyPair("RS256", { extractable: true })).privateKey,
);

const SA: ServiceAccount = {
  client_email: "sa@test.iam.gserviceaccount.com",
  private_key: PRIVATE_KEY_PEM,
};

afterEach(() => clearGoogleAuthCache());

function decodeJwtPayload(token: string): Record<string, unknown> {
  const part = token.split(".")[1];
  return JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
}

describe("parseServiceAccount", () => {
  it("parses a valid key JSON", () => {
    const raw = JSON.stringify({ ...SA, type: "service_account" });
    expect(parseServiceAccount(raw)).toEqual(SA);
  });

  it("rejects non-JSON and missing fields", () => {
    expect(() => parseServiceAccount("{not json")).toThrow(GoogleAuthError);
    expect(() => parseServiceAccount(JSON.stringify({ client_email: "a@b.c" }))).toThrow(GoogleAuthError);
    expect(() => parseServiceAccount(JSON.stringify({ client_email: "a@b.c", private_key: "nope" }))).toThrow(
      GoogleAuthError,
    );
  });
});

describe("getAccessToken", () => {
  it("exchanges a self-signed JWT for an access token, with Firestore scope", async () => {
    let nowMs = 1_700_000_000_000;
    const bodies: string[] = [];
    const token = await getAccessToken(SA, {
      now: () => nowMs,
      fetchImpl: (async (input, init) => {
        expect(String(input)).toBe("https://oauth2.googleapis.com/token");
        const body = String(init?.body ?? "");
        bodies.push(body);
        return new Response(JSON.stringify({ access_token: "tok-1", expires_in: 3600 }), { status: 200 });
      }) as typeof fetch,
    });
    expect(token).toBe("tok-1");
    const params = new URLSearchParams(bodies[0]);
    expect(params.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    const claims = decodeJwtPayload(params.get("assertion") ?? "");
    expect(claims.iss).toBe(SA.client_email);
    expect(claims.sub).toBe(SA.client_email);
    expect(claims.aud).toBe("https://oauth2.googleapis.com/token");
    expect(claims.scope).toBe("https://www.googleapis.com/auth/datastore");
    expect(Number(claims.exp) - Number(claims.iat)).toBe(3600);
  });

  it("caches until shortly before expiry, then exchanges again", async () => {
    let nowMs = 1_700_000_000_000;
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response(JSON.stringify({ access_token: `tok-${calls}`, expires_in: 3600 }), { status: 200 });
    }) as typeof fetch;
    await getAccessToken(SA, { now: () => nowMs, fetchImpl });
    await getAccessToken(SA, { now: () => nowMs, fetchImpl });
    expect(calls).toBe(1);
    // 58 minutes later: still cached (the refresh margin is one minute).
    nowMs += 58 * 60_000;
    await getAccessToken(SA, { now: () => nowMs, fetchImpl });
    expect(calls).toBe(1);
    nowMs += 2 * 60_000;
    const refreshed = await getAccessToken(SA, { now: () => nowMs, fetchImpl });
    expect(refreshed).toBe("tok-2");
    expect(calls).toBe(2);
  });

  it("surfaces upstream failures without leaking the key", async () => {
    await expect(
      getAccessToken(SA, {
        now: () => 1_700_000_000_000,
        fetchImpl: (async () =>
          new Response("invalid_grant: bad signature", { status: 400 })) as typeof fetch,
      }),
    ).rejects.toBeInstanceOf(GoogleAuthError);
  });

  it("rejects an unusable private key", async () => {
    await expect(
      getAccessToken({ ...SA, private_key: "not a pem" }, {
        now: () => 1_700_000_000_000,
        fetchImpl: (async () => new Response("{}", { status: 200 })) as typeof fetch,
      }),
    ).rejects.toBeInstanceOf(GoogleAuthError);
  });
});
