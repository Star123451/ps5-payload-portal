// Cloudflare Access JWT verification. The only identity source is the signed assertion; the
// Cf-Access-Authenticated-User-Email header is never read.

export interface AccessEnv {
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
}

export interface AccessDeps {
  // Returns the parsed body of <team>/cdn-cgi/access/certs. Throws on transport failure.
  fetchCerts(team: string): Promise<unknown>;
  now(): number;
}

export type AccessResult = { ok: true; email: string } | { ok: false; status: 401 | 503 };

export interface Access {
  verify(token: string, team: string, aud: string): Promise<string | null>;
}

const LEEWAY_S = 60;
const REFETCH_COOLDOWN_MS = 30_000;
const TEAM_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;

interface KeySet {
  keys: Map<string, CryptoKey>;
  loadedAt: number;
}

export function createAccess(deps: AccessDeps): Access {
  const sets = new Map<string, KeySet>();

  async function load(team: string): Promise<KeySet> {
    const set: KeySet = { keys: new Map(), loadedAt: deps.now() };
    const body = await deps.fetchCerts(team);
    const list = typeof body === "object" && body !== null && "keys" in body && Array.isArray(body.keys) ? body.keys : [];
    for (const raw of list) {
      if (typeof raw !== "object" || raw === null) continue;
      const { kty, kid, n, e, alg } = raw as Record<string, unknown>;
      if (kty !== "RSA" || typeof kid !== "string" || typeof n !== "string" || typeof e !== "string") continue;
      if (alg !== undefined && alg !== "RS256") continue;
      try {
        const key = await crypto.subtle.importKey(
          "jwk",
          { kty: "RSA", n, e, alg: "RS256", ext: true },
          { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
          false,
          ["verify"],
        );
        set.keys.set(kid, key);
      } catch {
        // A malformed key is skipped; tokens signed by it will simply not verify.
      }
    }
    sets.set(team, set);
    return set;
  }

  async function keyFor(team: string, kid: string): Promise<CryptoKey | null> {
    const current = sets.get(team);
    if (current) {
      const hit = current.keys.get(kid);
      if (hit) return hit;
      // Unknown kid: Access rotated keys. Refetch, but at most once per cooldown so forged kids cannot hammer the certs endpoint.
      if (deps.now() - current.loadedAt < REFETCH_COOLDOWN_MS) return null;
    }
    return (await load(team)).keys.get(kid) ?? null;
  }

  return {
    async verify(token, team, aud) {
      const parts = token.split(".");
      if (parts.length !== 3) return null;
      const [headerB64, payloadB64, sigB64] = parts;
      if (!B64URL_RE.test(headerB64) || !B64URL_RE.test(payloadB64) || !B64URL_RE.test(sigB64)) return null;

      const header = parseObject(decodeB64url(headerB64));
      if (!header || header.alg !== "RS256" || typeof header.kid !== "string") return null;
      const sig = decodeB64url(sigB64);
      const payloadBytes = decodeB64url(payloadB64);
      if (!sig || !payloadBytes) return null;

      const key = await keyFor(team, header.kid);
      if (!key) return null;
      const signed = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
      const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sig, signed);
      if (!ok) return null;

      const claims = parseObject(payloadBytes);
      if (!claims) return null;
      const nowS = deps.now() / 1000;
      if (claims.iss !== `https://${team}`) return null;
      const audList = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      if (!audList.includes(aud)) return null;
      if (typeof claims.exp !== "number" || !(claims.exp > nowS - LEEWAY_S)) return null;
      if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || claims.nbf > nowS + LEEWAY_S)) return null;
      if (typeof claims.email !== "string" || claims.email === "") return null;
      return claims.email;
    },
  };
}

// Fails closed: misconfigured or missing settings answer 503 to every request, including HTML and unknown paths.
export async function authorize(request: Request, env: AccessEnv, access: Access): Promise<AccessResult> {
  const team = env.ACCESS_TEAM_DOMAIN ?? "";
  const aud = env.ACCESS_AUD ?? "";
  if (!TEAM_RE.test(team) || aud === "") return { ok: false, status: 503 };
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token) return { ok: false, status: 401 };
  let email: string | null;
  try {
    email = await access.verify(token, team, aud);
  } catch {
    // Certs endpoint unreachable: we cannot decide, so refuse rather than guess.
    return { ok: false, status: 503 };
  }
  return email === null ? { ok: false, status: 401 } : { ok: true, email };
}

function decodeB64url(s: string): Uint8Array | null {
  try {
    const padded = s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=");
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function parseObject(bytes: Uint8Array | null): Record<string, unknown> | null {
  if (!bytes) return null;
  try {
    const v: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
