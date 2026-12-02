#!/usr/bin/env bun
/**
 * Package: gitea
 * Purpose: give a new Gitea its first administrator, without a person. Nobody registers
 *          by themselves in this Gitea, so a new one has no account at all until this
 *          makes one from GITEA_ADMIN_USER, GITEA_ADMIN_EMAIL and GITEA_ADMIN_PASSWORD
 *          in .env, through Gitea's own command line in its container.
 *          Acts only on a Gitea that has no administrator: once one exists, accounts
 *          and passwords are theirs and nothing is changed. Safe to repeat.
 * Usage:   bun packages/gitea/scripts/setup.ts   (from the project folder)
 * Called by: app.yaml (setup step)
 * Exit:    0 when Gitea has an administrator, 1 otherwise.
 *
 * @module
 */
import { envGet, gitea, ts } from "./_setup-env.ts";

function fail(message: string): never {
  console.error(`[gitea] ERROR: ${message}`);
  process.exit(1);
}

const user = envGet("GITEA_ADMIN_USER");
const email = envGet("GITEA_ADMIN_EMAIL");
const password = envGet("GITEA_ADMIN_PASSWORD");

const listed = gitea(["admin", "user", "list", "--admin"]);
if (!listed.ok) fail(`Gitea did not list its administrators: ${listed.err || listed.out.trim()}`);
// A header line, then one line per administrator.
const admins = listed.out
  .split("\n")
  .slice(1)
  .filter((line) => /^\d+\s/.test(line.trim()));
if (admins.length) {
  ts(`✓ Gitea has ${admins.length === 1 ? "an administrator" : `${admins.length} administrators`}; nothing to do.`);
  process.exit(0);
}
if (!user || !email || !password)
  fail("GITEA_ADMIN_USER, GITEA_ADMIN_EMAIL and GITEA_ADMIN_PASSWORD must be in .env to make the first administrator.");

const made = gitea([
  "admin",
  "user",
  "create",
  "--admin",
  "--username",
  user,
  "--email",
  email,
  "--password",
  password,
  "--must-change-password=false",
]);
if (!made.ok) fail(`Gitea did not make the administrator: ${made.err || made.out.trim()}`);
ts(`✓ First administrator made: ${user} signs in with GITEA_ADMIN_PASSWORD from .env.`);
