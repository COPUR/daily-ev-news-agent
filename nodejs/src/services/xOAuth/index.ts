import { env } from "../../config/env.js";
import { MongooseXOAuthRepository } from "../../infrastructure/mongodb/xOAuthRepository.js";
import { XdkOAuthProvider } from "../../infrastructure/x/xdkOAuthProvider.js";
import { XOAuthService } from "./service.js";

let singleton: XOAuthService | null = null;

export function xOAuthService(): XOAuthService {
  if (!singleton) {
    singleton = new XOAuthService(
      new MongooseXOAuthRepository(),
      new XdkOAuthProvider(),
      {
        config: () => ({
          clientId: String(env.TWITTER_OAUTH2_CLIENT_ID || ""),
          clientSecret: String(env.TWITTER_OAUTH2_CLIENT_SECRET || ""),
          redirectUri: String(env.TWITTER_OAUTH2_REDIRECT_URI || ""),
        }),
      },
    );
  }
  return singleton;
}

export { XOAuthError } from "./service.js";
