import { describe, expect, it } from "vitest";
import { generateKeyPair, SignJWT } from "jose";
import { AuthError, createFirebaseVerifier } from "../src/auth";

const PROJECT = "concrete-test";

async function makeVerifier(nowMs = Date.now()) {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const verifier = createFirebaseVerifier(PROJECT, async () => publicKey, () => nowMs);
  const sign = (claims: {
    issuer?: string;
    audience?: string;
    subject?: string | null;
    issuedAt?: number;
    expiresIn?: number;
  }) => {
    let builder = new SignJWT({})
      .setProtectedHeader({ alg: "RS256", typ: "JWT" })
      .setIssuer(claims.issuer ?? `https://securetoken.google.com/${PROJECT}`)
      .setAudience(claims.audience ?? PROJECT)
      .setIssuedAt(claims.issuedAt ?? Math.floor(nowMs / 1000))
      .setExpirationTime((claims.issuedAt ?? Math.floor(nowMs / 1000)) + (claims.expiresIn ?? 3600));
    if (claims.subject !== null) builder = builder.setSubject(claims.subject ?? "uid-42");
    return builder.sign(privateKey);
  };
  return { verifier, sign };
}

describe("firebase token verifier", () => {
  it("accepts a well-formed ID token and returns the uid", async () => {
    const { verifier, sign } = await makeVerifier();
    const token = await sign({ subject: "uid-42" });
    await expect(verifier(token)).resolves.toMatchObject({ uid: "uid-42", authMethod: "firebase" });
  });

  it("rejects a token whose sub is missing", async () => {
    const { verifier, sign } = await makeVerifier();
    const noSubject = await sign({ subject: null });
    await expect(verifier(noSubject)).rejects.toBeInstanceOf(AuthError);
  });

  it("rejects a token signed for another project (iss/aud)", async () => {
    const { verifier, sign } = await makeVerifier();
    const wrongIssuer = await sign({ issuer: "https://securetoken.google.com/other" });
    await expect(verifier(wrongIssuer)).rejects.toBeInstanceOf(AuthError);
    const wrongAudience = await sign({ audience: "other" });
    await expect(verifier(wrongAudience)).rejects.toBeInstanceOf(AuthError);
  });

  it("rejects an expired token", async () => {
    const { verifier, sign } = await makeVerifier();
    const expired = await sign({ expiresIn: -120 });
    await expect(verifier(expired)).rejects.toBeInstanceOf(AuthError);
  });

  it("rejects garbage input", async () => {
    const { verifier } = await makeVerifier();
    await expect(verifier("not-a-jwt")).rejects.toBeInstanceOf(AuthError);
  });
});
