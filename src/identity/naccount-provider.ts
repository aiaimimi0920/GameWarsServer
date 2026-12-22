import {
  createLocalJWKSet,
  type JSONWebKeySet,
  type JWTPayload,
  type JWTVerifyGetKey,
  type JWTVerifyOptions,
  jwtVerify,
} from "jose";
import { HttpError, principalRef } from "../http";
import { type NAccountEnv, naccountConfig } from "./naccount-config";
import { naccountEndpoints } from "./naccount-discovery";
import { providerJson } from "./naccount-http";

let keys:
  | {
      issuer: string;
      until: number;
      refreshAfter: number;
      resolve: ReturnType<typeof createLocalJWKSet>;
    }
  | undefined;
let loading: { issuer: string; promise: Promise<ReturnType<typeof createLocalJWKSet>> } | undefined;
let retryAfter: { issuer: string; at: number } | undefined;

async function verificationKeys(issuer: string, jwksUri: string, refresh = false) {
  if (!refresh && keys?.issuer === issuer && keys.until > Date.now()) return keys.resolve;
  if (loading?.issuer === issuer) return loading.promise;
  if (
    keys?.issuer === issuer &&
    keys.until > Date.now() &&
    (!refresh || keys.refreshAfter > Date.now())
  )
    return keys.resolve;
  if (retryAfter?.issuer === issuer && retryAfter.at > Date.now())
    throw new HttpError(503, "NACCOUNT_KEYS_UNAVAILABLE");
  retryAfter = { issuer, at: Date.now() + 30000 };
  if (keys?.issuer === issuer) keys.refreshAfter = retryAfter.at;
  const current = {
    issuer,
    promise: Promise.resolve().then(async () => {
      const jwks = await providerJson(jwksUri);
      if (
        !Array.isArray(jwks.keys) ||
        jwks.keys.length < 1 ||
        jwks.keys.length > 4 ||
        jwks.keys.some(
          (key: Record<string, unknown>) =>
            key?.kty !== "RSA" || key.alg !== "RS256" || key.use !== "sig" || key.d !== undefined,
        )
      )
        throw new HttpError(503, "NACCOUNT_KEYS_INVALID");
      keys = {
        issuer,
        until: Date.now() + 300000,
        refreshAfter: Date.now() + 30000,
        resolve: createLocalJWKSet(jwks as unknown as JSONWebKeySet),
      };
      retryAfter = undefined;
      return keys.resolve;
    }),
  };
  loading = current;
  try {
    return await current.promise;
  } finally {
    if (loading === current) loading = undefined;
  }
}

async function verifyToken(
  issuer: string,
  token: string,
  claims: JWTVerifyOptions,
): Promise<JWTPayload & { sub: string; exp: number }> {
  if (!token || token.length > 8192) throw new HttpError(401, "UNAUTHENTICATED");
  const { jwks_uri } = await naccountEndpoints(issuer);
  const resolve: JWTVerifyGetKey = async (header, input) => {
    if (typeof header?.kid !== "string" || !header.kid || header.kid.length > 128)
      throw new HttpError(401, "UNAUTHENTICATED");
    try {
      return await (await verificationKeys(issuer, jwks_uri))(header, input);
    } catch (error) {
      if ((error as { code?: string }).code !== "ERR_JWKS_NO_MATCHING_KEY") throw error;
      return (await verificationKeys(issuer, jwks_uri, true))(header, input);
    }
  };
  try {
    const { payload } = await jwtVerify(token, resolve, {
      ...claims,
      issuer,
      algorithms: ["RS256"],
      requiredClaims: ["sub", "iat", "exp", ...(claims.requiredClaims ?? [])],
    });
    const sub = principalRef(payload.sub);
    const { iat, exp } = payload;
    if (
      typeof iat !== "number" ||
      typeof exp !== "number" ||
      !Number.isSafeInteger(iat) ||
      !Number.isSafeInteger(exp) ||
      iat > Math.floor(Date.now() / 1000) ||
      exp <= iat
    )
      throw new HttpError(401, "UNAUTHENTICATED");
    return { ...payload, sub, exp };
  } catch (error) {
    if (error instanceof HttpError && error.status >= 500) throw error;
    throw new HttpError(401, "UNAUTHENTICATED");
  }
}

export async function validateNAccountLogin(
  env: NAccountEnv,
  idToken: string,
  accessToken: string,
) {
  const { issuer, clientId } = naccountConfig(env);
  const [id, access] = await Promise.all([
    verifyToken(issuer, idToken, { audience: clientId }),
    validateNAccountToken(env, accessToken, clientId),
  ]);
  if ((id.azp !== undefined && id.azp !== clientId) || id.sub !== access.principal) {
    throw new HttpError(401, "UNAUTHENTICATED");
  }
  return access;
}

export async function validateNAccountToken(
  env: NAccountEnv,
  token: string,
  clientId: string | readonly string[],
  expectedPrincipal?: string,
) {
  if (!token || token.length > 8192) throw new HttpError(401, "UNAUTHENTICATED");
  const { issuer } = naccountConfig(env);
  const p = await verifyToken(issuer, token, { requiredClaims: ["azp", "tokenType", "scope"] });
  if (
    (typeof clientId === "string"
      ? p.azp !== clientId
      : typeof p.azp !== "string" || !clientId.includes(p.azp)) ||
    p.tokenType !== "user" ||
    p.impersonatedBy !== undefined ||
    typeof p.scope !== "string" ||
    !p.scope.split(" ").includes("profile") ||
    (expectedPrincipal !== undefined && p.sub !== expectedPrincipal)
  )
    throw new HttpError(401, "UNAUTHENTICATED");
  const { userinfo_endpoint } = await naccountEndpoints(issuer);
  const user = await providerJson(userinfo_endpoint, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (user.sub !== p.sub) throw new HttpError(401, "UNAUTHENTICATED");
  return { principal: p.sub, expiresAt: p.exp * 1000 };
}
