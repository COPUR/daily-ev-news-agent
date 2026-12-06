import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
  type Base64URLString,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import {
  PasskeyCounterRegressionError,
  PasskeyVerificationFailedError,
  type WebAuthnPort,
} from "../../services/passkeyAuth/ports.js";

function transports(values: string[]): AuthenticatorTransportFuture[] {
  const allowed = new Set(["ble", "cable", "hybrid", "internal", "nfc", "smart-card", "usb"]);
  return values.filter((value) => allowed.has(value)) as AuthenticatorTransportFuture[];
}

export class SimpleWebAuthnAdapter implements WebAuthnPort {
  async generateRegistrationOptions(input: Parameters<WebAuthnPort["generateRegistrationOptions"]>[0]) {
    const options = await generateRegistrationOptions({
      rpName: input.rpName,
      rpID: input.rpId,
      userName: input.username,
      userDisplayName: "Daily EV operator",
      userID: Buffer.from(input.userHandle, "base64url"),
      attestationType: "none",
      timeout: 120_000,
      excludeCredentials: input.existingCredentials.map((credential) => ({
        id: credential.credentialId as Base64URLString,
        transports: transports(credential.transports),
      })),
      authenticatorSelection: {
        residentKey: "required",
        requireResidentKey: true,
        userVerification: "required",
      },
    });
    return { options: options as unknown as Record<string, unknown>, challenge: options.challenge };
  }

  async verifyRegistration(input: Parameters<WebAuthnPort["verifyRegistration"]>[0]) {
    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response: input.response as RegistrationResponseJSON,
        expectedChallenge: input.expectedChallenge,
        expectedOrigin: input.expectedOrigin,
        expectedRPID: input.expectedRpId,
        requireUserPresence: true,
        requireUserVerification: true,
      });
    } catch {
      throw new PasskeyVerificationFailedError("Passkey registration verification failed");
    }
    if (!verification.verified) return { verified: false, credential: null };
    const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;
    return {
      verified: true,
      credential: {
        credentialId: credential.id,
        publicKey: new Uint8Array(credential.publicKey),
        counter: credential.counter,
        deviceType: credentialDeviceType,
        backedUp: credentialBackedUp,
        transports: credential.transports ? [...credential.transports] : [],
      },
    };
  }

  async generateAuthenticationOptions(input: Parameters<WebAuthnPort["generateAuthenticationOptions"]>[0]) {
    const options = await generateAuthenticationOptions({
      rpID: input.rpId,
      timeout: 120_000,
      userVerification: "required",
      allowCredentials: input.allowedCredentials.map((credential) => ({
        id: credential.credentialId as Base64URLString,
        transports: transports(credential.transports),
      })),
    });
    return { options: options as unknown as Record<string, unknown>, challenge: options.challenge };
  }

  async verifyAuthentication(input: Parameters<WebAuthnPort["verifyAuthentication"]>[0]) {
    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response: input.response as AuthenticationResponseJSON,
        expectedChallenge: input.expectedChallenge,
        expectedOrigin: input.expectedOrigin,
        expectedRPID: input.expectedRpId,
        requireUserVerification: true,
        credential: {
          id: input.credential.credentialId as Base64URLString,
          publicKey: new Uint8Array(input.credential.publicKey),
          counter: input.credential.counter,
          transports: transports(input.credential.transports),
        },
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/counter value .* lower than expected/i.test(msg)) {
        throw new PasskeyCounterRegressionError();
      }
      throw new PasskeyVerificationFailedError("Passkey authentication verification failed");
    }
    return {
      verified: verification.verified,
      newCounter: verification.authenticationInfo.newCounter,
      backedUp: verification.authenticationInfo.credentialBackedUp,
    };
  }
}
