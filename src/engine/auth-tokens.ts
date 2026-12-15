import crypto from "node:crypto";
import type { IAuthTokenService } from "../shared/contracts.js";

function safeStringEqual(expected: string, candidate: string | undefined): boolean {
  if (typeof candidate !== "string" || candidate.length === 0) {
    return false;
  }
  const bufA = Buffer.from(expected, "utf8");
  const bufB = Buffer.from(candidate, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export class AuthTokenService implements IAuthTokenService {
  private readonly uiToken: string;

  public constructor(options?: { uiToken?: string }) {
    this.uiToken = options?.uiToken ?? crypto.randomBytes(24).toString("base64url");
  }

  public getUiToken(): string {
    return this.uiToken;
  }

  public verifyUiToken(candidate: string | undefined): boolean {
    return safeStringEqual(this.uiToken, candidate);
  }
}
