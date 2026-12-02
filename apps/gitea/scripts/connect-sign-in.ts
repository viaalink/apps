#!/usr/bin/env bun
/**
 * Package: gitea
 * Purpose: connect Gitea to Authentik, without a person. Gitea keeps its sign-in
 *          sources in its database, so this runs as a setup step after Gitea is up:
 *          Authentik makes the sign-in client (id and secret land in .env) and the
 *          source "authentik" is made or brought up to date through Gitea's own
 *          command line. Whoever Authentik lets in gets a Gitea account at the first
 *          sign-in; the administrator from .env keeps signing in with the password.
 *          Somebody whose address or name Gitea already has an account for gets that
 *          account only after giving its Gitea password once.
 *          With no Authentik in the project, or with Authentik not running,
 *          nothing changes. Safe to repeat.
 * Usage:   bun packages/gitea/scripts/connect-sign-in.ts
 * Called by: app.yaml (setup step)
 * Exit:    0 when connected or when there is no Authentik to connect to,
 *          1 when Authentik runs and the connection could not be made.
 *
 * @module
 */
import { authentikScript, envGet, fromEnvFile, gitea, ts } from "./_setup-env.ts";

/** The source's name in Gitea; it is part of the address Authentik answers at. */
const SOURCE = "authentik";
const CALLBACK = `/user/oauth2/${SOURCE}/callback`;

function fail(message: string): never {
  console.error(`[gitea] ERROR: ${message}`);
  process.exit(1);
}

const makeClient = authentikScript("oidc-client.ts", "Gitea");
if (!makeClient) process.exit(0);
const made = Bun.spawnSync(
  ["bun", makeClient, "gitea", `--redirect-path=${CALLBACK}`, "--name=Gitea", "--verified-email"],
  {
    stdout: "inherit",
    stderr: "inherit",
    env: { ...process.env },
  },
);
if (made.exitCode !== 0) fail("Authentik could not make the sign-in for Gitea.");

// Authentik's address must be the same for the browser and for the Gitea container.
// Published: its public address. Not published: authentik.localhost, which a browser
// resolves to this machine and the container reaches through its extra_hosts entry.
const published = envGet("AUTHENTIK_URL").replace(/\/+$/, "");
const authentikPort = envGet("AUTHENTIK_PORT");
const base = /^https?:\/\//.test(published)
  ? published
  : authentikPort
    ? `http://authentik.localhost:${authentikPort}`
    : "";
if (!base) fail("neither AUTHENTIK_URL nor AUTHENTIK_PORT is in .env.");
const clientId = fromEnvFile("GITEA_OAUTH_CLIENT_ID");
const clientSecret = fromEnvFile("GITEA_OAUTH_CLIENT_SECRET");
if (!clientId || !clientSecret) fail("GITEA_OAUTH_CLIENT_ID / GITEA_OAUTH_CLIENT_SECRET are not in .env.");

const listed = gitea(["admin", "auth", "list"]);
if (!listed.ok) fail(`Gitea did not list its sign-in sources: ${listed.err || listed.out.trim()}`);
// "ID  Name  Type  Enabled", one source per line.
const row = listed.out
  .split("\n")
  .map((line) => line.trim().split(/\s+/))
  .find((cells) => /^\d+$/.test(cells[0] ?? "") && cells[1] === SOURCE);
const source = [
  "--name",
  SOURCE,
  "--provider",
  "openidConnect",
  "--key",
  clientId,
  "--secret",
  clientSecret,
  "--auto-discover-url",
  `${base}/application/o/gitea/.well-known/openid-configuration`,
  "--scopes",
  "openid",
  "--scopes",
  "email",
  "--scopes",
  "profile",
];
const stored = row
  ? gitea(["admin", "auth", "update-oauth", "--id", row[0] as string, ...source])
  : gitea(["admin", "auth", "add-oauth", ...source]);
if (!stored.ok) fail(`Gitea refused the sign-in source: ${stored.err || stored.out.trim()}`);

// The login page offers it: that is what a person sees.
const port = envGet("GITEA_PORT");
const login = await fetch(`http://127.0.0.1:${port}/user/login`).catch((error: Error) => error);
if (login instanceof Error) fail(`Gitea's login page does not answer: ${login.message}`);
if (!(await login.text()).includes(`/user/oauth2/${SOURCE}`))
  fail("the sign-in source is stored, but Gitea's login page does not offer sign-in through Authentik.");
ts(
  row
    ? "✓ Sign-in through Authentik is connected (the source in Gitea is up to date)."
    : "✓ Sign-in through Authentik is connected; Gitea's login page offers it.",
);
