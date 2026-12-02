#!/usr/bin/env bun
/**
 * Package: linkding
 * Purpose: connect linkding to Authentik before it starts, without a person.
 *          linkding reads its sign-in settings only when its container starts,
 *          so this runs as a `prepare` step of `via app start`: it has Authentik
 *          make the sign-in client (id and secret land in .env) and turns the
 *          sign-in on in .env. Whoever Authentik lets in gets a linkding account
 *          of their own at the first sign-in; the admin from .env keeps signing
 *          in with the password.
 *          With no Authentik in the project, or with Authentik not running,
 *          nothing changes and linkding starts with what .env holds.
 *          Safe to repeat.
 * Usage:   bun packages/linkding/scripts/connect-sign-in.ts
 * Called by: app.yaml (prepare step)
 * Exit:    0 when connected or when there is no Authentik to connect to,
 *          1 when Authentik runs and the connection could not be made.
 *
 * @module
 */
import { authentikScript, envGet, fromEnvFile, setEnv, ts } from "./_setup-env.ts";

const makeClient = authentikScript("oidc-client.ts", "linkding");
if (!makeClient) process.exit(0);

const made = Bun.spawnSync(["bun", makeClient, "linkding", "--redirect-path=/oidc/callback/", "--name=linkding"], {
  stdout: "inherit",
  stderr: "inherit",
  env: { ...process.env },
});
if (made.exitCode !== 0) {
  console.error("[linkding] ERROR: Authentik could not make the sign-in for linkding.");
  process.exit(1);
}
// The compose file sends the browser to AUTHENTIK_URL, else to AUTHENTIK_LOCAL_URL
// (written to .env by Authentik's own script just now).
const web = (value: string): string => (/^https?:\/\//.test(value) ? value : "");
if (!web(envGet("AUTHENTIK_URL")) && !web(fromEnvFile("AUTHENTIK_LOCAL_URL"))) {
  console.error("[linkding] ERROR: neither AUTHENTIK_URL nor AUTHENTIK_LOCAL_URL is in .env.");
  process.exit(1);
}
if (fromEnvFile("LINKDING_OIDC_ENABLED") === "True") ts("✓ Sign-in through Authentik is already connected.");
else {
  if (!(await setEnv("LINKDING_OIDC_ENABLED", "True"))) {
    console.error("[linkding] ERROR: could not write LINKDING_OIDC_ENABLED to .env.");
    process.exit(1);
  }
  ts("Sign-in through Authentik is connected; linkding starts with it.");
}
