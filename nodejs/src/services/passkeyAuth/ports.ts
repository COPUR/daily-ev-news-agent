export type PasskeyCeremony = "registration" | "authentication";
export type PasskeyAuthorization = "bootstrap" | "session";

export type PasskeySessionAuthorization = {
  username: string;
  jti: string;
};

export class PasskeyCredentialConflictError extends Error {
  constructor() {
    super("Passkey credential already exists");
    this.name = "PasskeyCredentialConflictError";
  }
}

export type PasskeyCredentialRecord = {
  credentialId: string;
  publicKey: Uint8Array;
  counter: number;
  username: string;
  userHandle: string;
  rpId: string;
  displayName: string;
  deviceType: string;
  backedUp: boolean;
  transports: string[];
  bootstrapCredential: boolean;
  createdAt: Date;
  lastUsedAt: Date | null;
};

export type PasskeyChallengeRecord = {
  id: string;
  ceremony: PasskeyCeremony;
  challenge: string;
  origin: string;
  rpId: string;
  username: string;
  userHandle: string | null;
  authorization: PasskeyAuthorization;
  sessionSubject: string | null;
  sessionJti: string | null;
  expiresAt: Date;
};

export interface PasskeyRepositoryPort {
  countCredentials(): Promise<number>;
  findUserHandle(username: string): Promise<string | null>;
  listCredentialsByRpId(rpId: string): Promise<PasskeyCredentialRecord[]>;
  findCredential(credentialId: string): Promise<PasskeyCredentialRecord | null>;
  createCredential(credential: PasskeyCredentialRecord): Promise<void>;
  updateCredentialUsage(
    credentialId: string,
    expectedCounter: number,
    newCounter: number,
    backedUp: boolean,
    usedAt: Date,
  ): Promise<boolean>;
  createChallenge(challenge: PasskeyChallengeRecord): Promise<void>;
  consumeChallenge(id: string, ceremony: PasskeyCeremony, now: Date): Promise<PasskeyChallengeRecord | null>;
}

export type RegistrationCredentialResult = {
  credentialId: string;
  publicKey: Uint8Array;
  counter: number;
  deviceType: string;
  backedUp: boolean;
  transports: string[];
};

export interface WebAuthnPort {
  generateRegistrationOptions(input: {
    rpName: string;
    rpId: string;
    username: string;
    userHandle: string;
    existingCredentials: PasskeyCredentialRecord[];
  }): Promise<{ options: Record<string, unknown>; challenge: string }>;
  verifyRegistration(input: {
    response: unknown;
    expectedChallenge: string;
    expectedOrigin: string;
    expectedRpId: string;
  }): Promise<{ verified: boolean; credential: RegistrationCredentialResult | null }>;
  generateAuthenticationOptions(input: {
    rpId: string;
    allowedCredentials: PasskeyCredentialRecord[];
  }): Promise<{ options: Record<string, unknown>; challenge: string }>;
  verifyAuthentication(input: {
    response: unknown;
    expectedChallenge: string;
    expectedOrigin: string;
    expectedRpId: string;
    credential: PasskeyCredentialRecord;
  }): Promise<{ verified: boolean; newCounter: number; backedUp: boolean }>;
}
