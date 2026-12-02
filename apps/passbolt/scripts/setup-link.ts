#!/usr/bin/env bun
/**
 * Package: passbolt
 * Purpose: print a link for a person to get into their Passbolt account:
 *            - an account whose setup is not finished gets a new one-time setup
 *              link (older links stop working);
 *            - with --recover, an account that finished its setup gets a
 *              one-time recovery link, for a lost key or passphrase
 *              (`cake passbolt recover_user --create`).
 *          Without an address the first administrator from .env is meant.
 *          Whoever holds such a link takes the account: hand it over in person.
 * Usage:   bun packages/passbolt/scripts/setup-link.ts [address] [--recover]   (from the project folder)
 * Exit:    0 when a link was printed, 1 otherwise.
 *
 * @module
 */
import { account, cake, setupLink } from "./_passbolt.ts";
import { envGet, passboltContainer, running, ts } from "./_setup-env.ts";

const container = passboltContainer();

function fail(message: string): never {
  console.error(`[passbolt] ERROR: ${message}`);
  process.exit(1);
}

const args = process.argv.slice(2);
const recover = args.includes("--recover");
const email = (args.find((a) => !a.startsWith("--")) ?? envGet("PASSBOLT_ADMIN_EMAIL")).trim();
if (!email) fail("no address given and PASSBOLT_ADMIN_EMAIL is not in .env.");
if (!running(container)) fail(`the container ${container} is not running. Start it: via app start passbolt`);

const known = account(container, email, true);
if (typeof known === "string") fail(`Passbolt did not answer:\n${known}`);
if (!known.exists || !known.id)
  fail(
    `Passbolt has no account for ${email}. The first administrator is registered by the setup: via app setup passbolt`,
  );
if (!known.active) {
  if (!known.token) fail(`Passbolt made no setup token for ${email}.`);
  ts(`Setup link for ${email} (works once, for 10 days; earlier links stopped working):`);
  ts(setupLink(known.base, known.id, known.token));
  process.exit(0);
}
if (!recover)
  fail(
    `${email} has finished the setup and signs in with the key and passphrase in their browser. For a lost key or passphrase, ask for a recovery link: add --recover`,
  );
const made = cake(container, "recover_user", "-u", email, "--create");
const link = /https?:\/\/\S+\/setup\/recover\/start\/\S+/.exec(made.out)?.[0];
if (!made.ok || !link) fail(`cake passbolt recover_user gave no link:\n${made.out.split("\n").slice(-5).join("\n")}`);
ts(`Recovery link for ${email} (works once):`);
ts(link);
