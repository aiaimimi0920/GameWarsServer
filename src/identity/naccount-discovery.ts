import { HttpError } from "../http";
import { providerJson } from "./naccount-http";

const paths = {
  authorization_endpoint: "/oauth2/v1/authorize",
  token_endpoint: "/oauth2/v1/token",
  userinfo_endpoint: "/oauth2/v1/userinfo",
  jwks_uri: "/.well-known/jwks.json",
  revocation_endpoint: "/oauth2/v1/revoke",
  end_session_endpoint: "/oauth2/v1/logout",
} as const;

type Endpoints = Record<keyof typeof paths, string>;
let cached: { issuer: string; until: number; endpoints: Endpoints } | undefined;
let inflight: { issuer: string; promise: Promise<Endpoints> } | undefined;

export async function naccountEndpoints(issuer: string) {
  if (cached?.issuer === issuer && cached.until > Date.now()) return cached.endpoints;
  if (inflight?.issuer === issuer) return inflight.promise;
  const current = {
    issuer,
    promise: (async () => {
      const document = await providerJson(`${issuer}/.well-known/openid-configuration`, {}, 3000);
      for (const [field, expected] of [
        ["code_challenge_methods_supported", "S256"],
        ["token_endpoint_auth_methods_supported", "none"],
        ["id_token_signing_alg_values_supported", "RS256"],
      ] as const) {
        const values = document[field];
        if (!Array.isArray(values) || !values.includes(expected))
          throw new HttpError(503, "NACCOUNT_DISCOVERY_INVALID");
      }
      if (
        document.issuer !== issuer ||
        Object.entries(paths).some(([field, route]) => document[field] !== `${issuer}${route}`)
      )
        throw new HttpError(503, "NACCOUNT_DISCOVERY_INVALID");
      const endpoints = document as Endpoints;
      cached = { issuer, endpoints, until: Date.now() + 300000 };
      return endpoints;
    })(),
  };
  inflight = current;
  try {
    return await current.promise;
  } finally {
    if (inflight === current) inflight = undefined;
  }
}
