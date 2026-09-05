import {
  SignJWT,
  exportJWK,
  type JWK,
  generateKeyPair,
} from "jose";

export type DpopKeyPair = {
  alg: "ES256";
  privateKey: CryptoKey | Uint8Array;
  publicJwk: JWK;
};

async function sha256Base64Url(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(String(value || ""));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const chars = String.fromCharCode(...new Uint8Array(digest));
  return btoa(chars).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export async function generateDpopKeyPair(): Promise<DpopKeyPair> {
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: false });
  const publicJwk = await exportJWK(publicKey);
  return {
    alg: "ES256",
    privateKey,
    publicJwk,
  };
}

export function canonicalizeDpopHtu(value: string): string {
  const url = new URL(String(value || ""));
  url.search = "";
  url.hash = "";
  return url.toString();
}

export async function createDpopProof(args: {
  keyPair: DpopKeyPair;
  htm: string;
  htu: string;
  accessToken?: string;
  nonce?: string;
}): Promise<string> {
  const iat = Math.floor(Date.now() / 1000);
  const jwt = new SignJWT({
    htm: String(args.htm || "GET").toUpperCase(),
    htu: canonicalizeDpopHtu(args.htu),
    iat,
    jti: crypto.randomUUID(),
    ...(args.nonce ? { nonce: args.nonce } : {}),
    ...(args.accessToken ? { ath: await sha256Base64Url(args.accessToken) } : {}),
  })
    .setProtectedHeader({
      typ: "dpop+jwt",
      alg: "ES256",
      jwk: args.keyPair.publicJwk,
    });

  return jwt.sign(args.keyPair.privateKey);
}
