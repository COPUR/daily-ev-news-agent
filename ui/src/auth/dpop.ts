import {
  SignJWT,
  exportJWK,
  importJWK,
  type JWK,
  type KeyLike,
  generateKeyPair,
} from "jose";

export type DpopKeyPair = {
  alg: "ES256";
  privateJwk: JWK;
  publicJwk: JWK;
};

async function sha256Base64Url(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(String(value || ""));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const chars = String.fromCharCode(...new Uint8Array(digest));
  return btoa(chars).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export async function generateDpopKeyPair(): Promise<DpopKeyPair> {
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  const privateJwk = await exportJWK(privateKey);
  const publicJwk = await exportJWK(publicKey);
  return {
    alg: "ES256",
    privateJwk,
    publicJwk,
  };
}

async function importPrivateKey(jwk: JWK): Promise<CryptoKey | KeyLike | Uint8Array> {
  return importJWK(jwk, "ES256");
}

export async function createDpopProof(args: {
  keyPair: DpopKeyPair;
  htm: string;
  htu: string;
  accessToken?: string;
  nonce?: string;
}): Promise<string> {
  const key = await importPrivateKey(args.keyPair.privateJwk);
  const iat = Math.floor(Date.now() / 1000);
  const jwt = new SignJWT({
    htm: String(args.htm || "GET").toUpperCase(),
    htu: String(args.htu || ""),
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

  return jwt.sign(key);
}
