import { describe, expect, test } from "bun:test";
import { type AccessEnv, authorize, createAccess } from "./access";

const TEAM = "example.cloudflareaccess.com";
const AUD = "aud-tag-123";
const NOW_MS = 1_700_000_000_000;
const NOW_S = NOW_MS / 1000;
const KID = "kid-1";

const pair = await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
  true,
  ["sign", "verify"],
);
const otherPair = await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
  true,
  ["sign", "verify"],
);
const publicJwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: KID, alg: "RS256", use: "sig" };

function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function encodeJson(value: unknown): string {
  return b64url(new TextEncoder().encode(JSON.stringify(value)));
}

async function sign(
  headerB64: string,
  payloadB64: string,
  key: CryptoKey = pair.privateKey,
): Promise<string> {
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${headerB64}.${payloadB64}`));
  return b64url(new Uint8Array(sig));
}

function claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: `https://${TEAM}`,
    aud: [AUD],
    email: "ops@example.com",
    exp: NOW_S + 300,
    iat: NOW_S - 10,
    nbf: NOW_S - 10,
    ...overrides,
  };
}

async function token(
  payload: Record<string, unknown> = claims(),
  header: Record<string, unknown> = { alg: "RS256", kid: KID, typ: "JWT" },
  key: CryptoKey = pair.privateKey,
): Promise<string> {
  const h = encodeJson(header);
  const p = encodeJson(payload);
  return `${h}.${p}.${await sign(h, p, key)}`;
}

function makeAccess(certs: { keys: unknown[] } = { keys: [publicJwk] }) {
  const state = { fetches: 0, now: NOW_MS };
  const access = createAccess({
    fetchCerts: async () => {
      state.fetches++;
      return certs;
    },
    now: () => state.now,
  });
  return { access, state };
}

const ENV: AccessEnv = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD };

describe("verify", () => {
  test("accepts a valid token and returns the signed email", async () => {
    const { access } = makeAccess();
    expect(await access.verify(await token(), TEAM, AUD)).toBe("ops@example.com");
  });

  test("accepts a string aud claim that matches", async () => {
    const { access } = makeAccess();
    expect(await access.verify(await token(claims({ aud: AUD })), TEAM, AUD)).toBe("ops@example.com");
  });

  test("rejects an expired token", async () => {
    const { access } = makeAccess();
    expect(await access.verify(await token(claims({ exp: NOW_S - 120 })), TEAM, AUD)).toBeNull();
  });

  test("tolerates 60 seconds of clock skew past exp", async () => {
    const { access } = makeAccess();
    expect(await access.verify(await token(claims({ exp: NOW_S - 30 })), TEAM, AUD)).toBe("ops@example.com");
  });

  test("rejects a token not yet valid by more than the leeway", async () => {
    const { access } = makeAccess();
    expect(await access.verify(await token(claims({ nbf: NOW_S + 120 })), TEAM, AUD)).toBeNull();
  });

  test("rejects a wrong audience", async () => {
    const { access } = makeAccess();
    expect(await access.verify(await token(claims({ aud: ["someone-else"] })), TEAM, AUD)).toBeNull();
  });

  test("rejects a wrong issuer", async () => {
    const { access } = makeAccess();
    expect(await access.verify(await token(claims({ iss: "https://evil.cloudflareaccess.com" })), TEAM, AUD)).toBeNull();
  });

  test("rejects a token with no email claim", async () => {
    const { access } = makeAccess();
    const noEmail = claims();
    delete noEmail.email;
    expect(await access.verify(await token(noEmail), TEAM, AUD)).toBeNull();
  });

  test("rejects alg none with an empty signature", async () => {
    const { access } = makeAccess();
    const h = encodeJson({ alg: "none", kid: KID });
    const p = encodeJson(claims());
    expect(await access.verify(`${h}.${p}.`, TEAM, AUD)).toBeNull();
  });

  test("rejects HS256 even when the kid is known (key confusion)", async () => {
    const { access } = makeAccess();
    const h = encodeJson({ alg: "HS256", kid: KID });
    const p = encodeJson(claims());
    const hmacKey = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode("public-key-bytes-as-secret"),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sig = b64url(new Uint8Array(await crypto.subtle.sign("HMAC", hmacKey, new TextEncoder().encode(`${h}.${p}`))));
    expect(await access.verify(`${h}.${p}.${sig}`, TEAM, AUD)).toBeNull();
  });

  test("rejects a token whose payload was altered after signing", async () => {
    const { access } = makeAccess();
    const real = await token();
    const [h, , s] = real.split(".");
    const forged = encodeJson(claims({ email: "attacker@example.com" }));
    expect(await access.verify(`${h}.${forged}.${s}`, TEAM, AUD)).toBeNull();
  });

  test("rejects a token signed by a different key with a known kid", async () => {
    const { access } = makeAccess();
    expect(await access.verify(await token(claims(), { alg: "RS256", kid: KID }, otherPair.privateKey), TEAM, AUD)).toBeNull();
  });

  test("rejects a token with an unknown kid", async () => {
    const { access } = makeAccess();
    expect(await access.verify(await token(claims(), { alg: "RS256", kid: "nope" }), TEAM, AUD)).toBeNull();
  });

  test("rejects a malformed token", async () => {
    const { access } = makeAccess();
    expect(await access.verify("not-a-jwt", TEAM, AUD)).toBeNull();
    expect(await access.verify("a.b", TEAM, AUD)).toBeNull();
    expect(await access.verify("a.b.c.d", TEAM, AUD)).toBeNull();
  });

  test("refetches certs for an unknown kid only after the cooldown", async () => {
    const { access, state } = makeAccess();
    expect(await access.verify(await token(), TEAM, AUD)).toBe("ops@example.com");
    expect(state.fetches).toBe(1);

    const unknown = await token(claims(), { alg: "RS256", kid: "rotated" });
    expect(await access.verify(unknown, TEAM, AUD)).toBeNull();
    expect(state.fetches).toBe(1);

    state.now = NOW_MS + 31_000;
    expect(await access.verify(unknown, TEAM, AUD)).toBeNull();
    expect(state.fetches).toBe(2);
  });

  test("picks up a rotated key after the cooldown", async () => {
    const rotatedJwk = { ...publicJwk, kid: "rotated" };
    const certs = { keys: [publicJwk] as unknown[] };
    const { access, state } = makeAccess(certs);
    expect(await access.verify(await token(), TEAM, AUD)).toBe("ops@example.com");

    certs.keys = [rotatedJwk];
    state.now = NOW_MS + 31_000;
    expect(await access.verify(await token(claims(), { alg: "RS256", kid: "rotated" }), TEAM, AUD)).toBe("ops@example.com");
  });
});

describe("authorize", () => {
  test("returns the verified email from the JWT", async () => {
    const { access } = makeAccess();
    const req = new Request("https://portal-admin.mart.fyi/", {
      headers: { "Cf-Access-Jwt-Assertion": await token() },
    });
    expect(await authorize(req, ENV, access)).toEqual({ ok: true, email: "ops@example.com" });
  });

  test("ignores a forged Cf-Access-Authenticated-User-Email header when no JWT is present", async () => {
    const { access } = makeAccess();
    const req = new Request("https://portal-admin.mart.fyi/", {
      headers: { "Cf-Access-Authenticated-User-Email": "boss@example.com" },
    });
    expect(await authorize(req, ENV, access)).toEqual({ ok: false, status: 401 });
  });

  test("the JWT email wins over a forged email header", async () => {
    const { access } = makeAccess();
    const req = new Request("https://portal-admin.mart.fyi/", {
      headers: {
        "Cf-Access-Jwt-Assertion": await token(),
        "Cf-Access-Authenticated-User-Email": "boss@example.com",
      },
    });
    expect(await authorize(req, ENV, access)).toEqual({ ok: true, email: "ops@example.com" });
  });

  test("answers 401 for an invalid token", async () => {
    const { access } = makeAccess();
    const req = new Request("https://portal-admin.mart.fyi/", {
      headers: { "Cf-Access-Jwt-Assertion": await token(claims({ aud: "wrong" })) },
    });
    expect(await authorize(req, ENV, access)).toEqual({ ok: false, status: 401 });
  });

  test("answers 503 when the certs endpoint throws", async () => {
    const access = createAccess({
      fetchCerts: async () => {
        throw new Error("network down");
      },
      now: () => NOW_MS,
    });
    const req = new Request("https://portal-admin.mart.fyi/", {
      headers: { "Cf-Access-Jwt-Assertion": await token() },
    });
    expect(await authorize(req, ENV, access)).toEqual({ ok: false, status: 503 });
  });

  test("answers 503 when ACCESS_TEAM_DOMAIN is empty, even with a valid token", async () => {
    const { access } = makeAccess();
    const req = new Request("https://portal-admin.mart.fyi/", {
      headers: { "Cf-Access-Jwt-Assertion": await token() },
    });
    expect(await authorize(req, { ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: AUD }, access)).toEqual({ ok: false, status: 503 });
  });

  test("answers 503 when ACCESS_TEAM_DOMAIN is malformed", async () => {
    const { access } = makeAccess();
    const req = new Request("https://portal-admin.mart.fyi/", {
      headers: { "Cf-Access-Jwt-Assertion": await token() },
    });
    for (const team of ["https://example.cloudflareaccess.com", "localhost", "a b.example", "example.com/evil"]) {
      expect(await authorize(req, { ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: AUD }, access)).toEqual({ ok: false, status: 503 });
    }
  });

  test("answers 503 when ACCESS_AUD is empty", async () => {
    const { access } = makeAccess();
    const req = new Request("https://portal-admin.mart.fyi/", {
      headers: { "Cf-Access-Jwt-Assertion": await token() },
    });
    expect(await authorize(req, { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: "" }, access)).toEqual({ ok: false, status: 503 });
  });

  test("answers 503 when the env vars are missing entirely", async () => {
    const { access } = makeAccess();
    const req = new Request("https://portal-admin.mart.fyi/");
    expect(await authorize(req, {}, access)).toEqual({ ok: false, status: 503 });
  });
});
