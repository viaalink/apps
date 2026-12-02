#!/usr/bin/env bun
/**
 * Package: passbolt
 * Purpose: set Passbolt up after it started, as far as that goes without a
 *          person:
 *            1. Passbolt's own healthcheck must pass for the database, the
 *               server's GPG key and the metadata keys; tables that are behind
 *               are migrated. What else the healthcheck names is printed.
 *            2. The first administrator (PASSBOLT_ADMIN_EMAIL and names in
 *               .env) is registered with `cake passbolt register_user`, and
 *               the one-time setup link is printed, this once. Finishing the
 *               setup is that person's part: the link opens in a browser with
 *               Passbolt's extension, which makes their key and asks for a
 *               passphrase nobody else ever sees.
 *            3. It says where mail goes, or that mail is not connected.
 *          Safe to run on every start: an account that exists is left alone,
 *          and .env is not written.
 * Usage:   bun packages/passbolt/scripts/setup.ts   (from the project folder)
 * Called by: `via app setup passbolt` (app.yaml), which the start recipe runs.
 * Needs:   PASSBOLT_PORT in .env; PASSBOLT_ADMIN_EMAIL to register the administrator.
 * Exit:    0 when Passbolt is healthy and its administrator is registered or
 *          none was asked for, 1 otherwise.
 *
 * @module
 */
import { relative } from "node:path";
import { account, cake, setupLink } from "./_passbolt.ts";
import { envGet, passboltContainer, projectRoot, running, ts } from "./_setup-env.ts";

const container = passboltContainer();

function fail(message: string): never {
  console.error(`[passbolt] ERROR: ${message}`);
  process.exit(1);
}
/** How this project asks for a setup link again. */
const linkCommand = `bun ${relative(projectRoot, import.meta.dir) || "."}/setup-link.ts`;

if (!running(container)) fail(`the container ${container} is not running. Start it: via app start passbolt`);

// 1. Passbolt's own healthcheck.
const checks = (...filters: string[]): { fails: string[]; said: string } => {
  const run = cake(
    container,
    "healthcheck",
    "--hide-pass",
    "--hide-help",
    "--hide-notice",
    "--hide-warning",
    ...filters.flatMap((f) => ["--filter", f]),
  );
  return {
    said: run.out,
    fails: run.out
      .split("\n")
      .filter((line) => /^\s*\[FAIL\]/.test(line) && !/error\(s\) found/.test(line))
      .map((line) => line.replace(/^\s*\[FAIL\]\s*/, "").trim()),
  };
};
let must = checks("database", "gpg", "metadata");
// The web server answers a moment before the first start has made its tables.
for (let waited = 0; must.fails.length && waited < 90; waited += 5) {
  await Bun.sleep(5000);
  must = checks("database", "gpg", "metadata");
}
if (!/Healthcheck shell/.test(must.said)) fail(`Passbolt's healthcheck did not run:\n${must.said.slice(-600)}`);
if (must.fails.length)
  fail(
    `Passbolt's healthcheck fails for its database or its keys:\n${must.fails.map((f) => `  - ${f}`).join("\n")}\nRead more: docker logs ${container}`,
  );
let rest = checks("application", "core", "jwt", "config-files", "environment");
if (rest.fails.some((f) => /database schema/i.test(f))) {
  ts("The database tables are behind; migrating...");
  const migrated = cake(container, "migrate");
  if (!migrated.ok) fail(`cake passbolt migrate failed:\n${migrated.out.split("\n").slice(-8).join("\n")}`);
  rest = checks("application", "core", "jwt", "config-files", "environment");
  if (rest.fails.some((f) => /database schema/i.test(f))) fail("the database tables are still behind after migrating.");
}
ts("✓ Passbolt's healthcheck passes for the database, the server's GPG key and the metadata keys.");

// 2. The first administrator.
const email = envGet("PASSBOLT_ADMIN_EMAIL").trim();
if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))
  fail(`PASSBOLT_ADMIN_EMAIL "${email}" is not an e-mail address.`);
const firstName = envGet("PASSBOLT_ADMIN_FIRST_NAME").trim();
const lastName = envGet("PASSBOLT_ADMIN_LAST_NAME").trim();
if (email && (!firstName || !lastName))
  fail("PASSBOLT_ADMIN_FIRST_NAME and PASSBOLT_ADMIN_LAST_NAME must be in .env next to PASSBOLT_ADMIN_EMAIL.");
const known = account(container, email);
if (typeof known === "string") fail(`Passbolt did not say which accounts it has:\n${known}`);
const mail = envGet("PASSBOLT_SMTP_HOST");
if (!email) {
  ts(
    known.admins
      ? `✓ Passbolt has ${known.admins} administrator(s).`
      : "No administrator yet: put PASSBOLT_ADMIN_EMAIL (and PASSBOLT_ADMIN_FIRST_NAME, PASSBOLT_ADMIN_LAST_NAME) in .env and run the setup again: via app setup passbolt",
  );
} else if (known.exists) {
  if (known.role !== "admin") ts(`${email} has an account, but is not an administrator (role: ${known.role}).`);
  else if (known.active) ts(`✓ ${email} is an administrator and has finished the setup.`);
  else ts(`✓ ${email} is registered as administrator; the setup is not finished yet. The link again: ${linkCommand}`);
} else {
  const made = cake(container, "register_user", "-u", email, "-f", firstName, "-l", lastName, "-r", "admin");
  const now = account(container, email);
  if (!made.ok || typeof now === "string" || !now.exists || !now.id || !now.token)
    fail(`cake passbolt register_user did not register ${email}:\n${made.out.split("\n").slice(-6).join("\n")}`);
  ts(`✓ ${email} is registered as the first administrator.`);
  ts("");
  ts("  The one-time setup link (works once, for 10 days; shown this once):");
  ts(`  ${setupLink(now.base, now.id, now.token)}`);
  ts("");
  ts("  Open it in a browser that has Passbolt's extension. It makes your key and asks for a");
  ts("  passphrase; keep the recovery kit it offers.");
  ts(
    mail
      ? "  The same link is in the mail Passbolt sent to that address."
      : `  A new link when this one is lost: ${linkCommand}`,
  );
}

// 3. Mail, the address, and what else the healthcheck names.
ts(
  mail
    ? `✓ Mail goes through ${mail}:${envGet("PASSBOLT_SMTP_PORT")}.`
    : `Mail is not connected: invitations and account recovery wait in Passbolt's queue. Hand people their link yourself (${linkCommand}), or name a relay in .env (PASSBOLT_SMTP_HOST and the keys next to it).`,
);
const wanted = (envGet("PASSBOLT_URL") || envGet("PASSBOLT_LOCAL_URL")).replace(/\/+$/, "");
if (known.base !== wanted)
  ts(
    `Passbolt runs with the address ${known.base}, .env says ${wanted}: start it again to move it (via app start passbolt).`,
  );
if (!known.base.startsWith("https://"))
  ts(
    `Passbolt's browser extension works on an https address only; ${known.base} is not one. Give it an address: via net apply`,
  );
// Left out: the folder of the session keys belongs to the user the image runs as, so it is always
// writable for it; https is the proxy's part, so Passbolt itself does not force it; and on an
// http address the https checks fail by design (said above).
const notes = rest.fails.filter(
  (f) =>
    !/jwt\/ directory should not be writable|not configured to force SSL/.test(f) &&
    (known.base.startsWith("https://") || !/SSL|HTTPS|Could not reach/i.test(f)),
);
for (const note of notes) ts(`  healthcheck: ${note}`);
