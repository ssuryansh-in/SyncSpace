import { describe, expect, it } from "vitest";
import argon2 from "argon2";
import { createAuth } from "../src/auth/index.js";
import { loadEnv } from "../src/config/env.js";

describe("Better Auth Runtime Configuration", () => {
  it("initializes cleanly with Argon2id and mapped schema fields", () => {
    const env = loadEnv({
      NODE_ENV: "test",
      BETTER_AUTH_SECRET: "12345678901234567890123456789012",
      BETTER_AUTH_URL: "http://127.0.0.1:4000",
      ALLOWED_ORIGINS: "http://localhost:3000,http://127.0.0.1:3000",
    });

    const authInstance = createAuth({
      db: {} as any,
      env,
    });

    expect(authInstance).toBeDefined();
    expect(typeof authInstance.handler).toBe("function");
    expect(authInstance.options.user?.fields?.name).toBe("displayName");
    expect(authInstance.options.emailAndPassword?.requireEmailVerification).toBe(true);
    expect(authInstance.options.emailAndPassword?.autoSignIn).toBe(false);
  });

  it("hashes and verifies passwords using Argon2id", async () => {
    const env = loadEnv({
      NODE_ENV: "test",
      BETTER_AUTH_SECRET: "12345678901234567890123456789012",
      BETTER_AUTH_URL: "http://127.0.0.1:4000",
    });

    const authInstance = createAuth({
      db: {} as any,
      env,
    });

    const hashFn = authInstance.options.emailAndPassword?.password?.hash;
    const verifyFn = authInstance.options.emailAndPassword?.password?.verify;

    expect(hashFn).toBeDefined();
    expect(verifyFn).toBeDefined();

    const plainPassword = "SuperSecretPassword123!";
    const hash = await hashFn!(plainPassword);

    // Verify hash begins with Argon2id identifier
    expect(hash.startsWith("$argon2id$")).toBe(true);

    // Verify correct password succeeds
    const isCorrect = await verifyFn!({ hash, password: plainPassword });
    expect(isCorrect).toBe(true);

    // Verify wrong password fails
    const isWrong = await verifyFn!({ hash, password: "IncorrectPassword" });
    expect(isWrong).toBe(false);
  });

  it("derives normalized trustedOrigins and configures explicit HttpOnly, SameSite=Lax, and environment-scoped Secure cookie attributes", () => {
    const prodEnv = loadEnv({
      NODE_ENV: "production",
      DATABASE_URL: "postgres://user:password@localhost:5432/syncspace",
      BETTER_AUTH_SECRET: "a_very_secure_secret_with_more_than_32_characters_here",
      BETTER_AUTH_URL: "https://auth.syncspace.dev",
      ALLOWED_ORIGINS: " https://APP.syncspace.dev , https://admin.syncspace.dev ",
      RESEND_API_KEY: "re_valid_api_key_here",
    });

    const prodAuth = createAuth({
      db: {} as any,
      env: prodEnv,
    });

    expect(prodAuth.options.trustedOrigins).toEqual([
      "https://app.syncspace.dev",
      "https://admin.syncspace.dev",
    ]);
    expect(prodAuth.options.advanced?.cookiePrefix).toBe("syncspace");
    expect(prodAuth.options.advanced?.disableOriginCheck).toBe(false);
    expect(prodAuth.options.advanced?.useSecureCookies).toBe(true);
    expect(prodAuth.options.advanced?.defaultCookieAttributes).toEqual({
      httpOnly: true,
      sameSite: "lax",
      secure: true,
    });

    for (const nodeEnv of ["development", "test"] as const) {
      const nonProdEnv = loadEnv({
        NODE_ENV: nodeEnv,
        BETTER_AUTH_SECRET: "12345678901234567890123456789012",
        BETTER_AUTH_URL: "http://localhost:4000",
        ALLOWED_ORIGINS: "http://localhost:3000",
      });

      const nonProdAuth = createAuth({
        db: {} as any,
        env: nonProdEnv,
      });

      expect(nonProdAuth.options.advanced?.useSecureCookies).toBe(false);
      expect(nonProdAuth.options.advanced?.defaultCookieAttributes).toEqual({
        httpOnly: true,
        sameSite: "lax",
        secure: false,
      });
    }
  });
});

