#!/usr/bin/env bun
/**
 * Package: passbolt
 * Purpose: let Authentik decide who has an account in Passbolt, without a person.
 *          Passbolt's Community Edition cannot sign in through Authentik, so the
 *          two are tied another way: the people of one Authentik group
 *          (PASSBOLT_ACCOUNTS_GROUP) get an account here, and lose the use of it
 *          when they leave the group (accounts-sync.php).
 *          This step gives Passbolt what it needs for that when Authentik runs in
 *          the project: an account of its own in Authentik that may only read
 *          people and groups, and a token for it, written to .env. It also puts
 *          the script where Passbolt's container reads it.
 *          Without Authentik nothing is tied: accounts are made in Passbolt itself.
 *          A token .env already names is kept, also one for an Authentik elsewhere
 *          (PASSBOLT_ACCOUNTS_URL names it).
 * Usage:   bun packages/passbolt/scripts/connect-accounts.ts   (from the project folder)
 * Called by: app.yaml (prepare step), before every start.
 * Exit:    0 always but for an Authentik that runs and refuses.
 *
 * @module
 */
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { envGet, fromEnvFile, running, setEnv, ts } from "./_setup-env.ts";

// The script goes into the app's data folder at every start: the container reads it there.
const dataDir = process.env["VIA_APP_DATA_DIR"];
if (dataDir) {
  mkdirSync(join(dataDir, "accounts"), { recursive: true });
  copyFileSync(join(import.meta.dir, "accounts-sync.php"), join(dataDir, "accounts", "sync.php"));
  copyFileSync(join(import.meta.dir, "accounts-round.sh"), join(dataDir, "accounts", "round.sh"));
}

const prefix = envGet("CONTAINER_PREFIX");
const authentik = `${prefix}authentik`;
if (fromEnvFile("PASSBOLT_ACCOUNTS_TOKEN") && fromEnvFile("PASSBOLT_ACCOUNTS_URL")) {
  ts(
    `Accounts: decided by Authentik at ${fromEnvFile("PASSBOLT_ACCOUNTS_URL")}, group ${envGet("PASSBOLT_ACCOUNTS_GROUP")}.`,
  );
  process.exit(0);
}
if (!running(authentik)) {
  ts("Accounts: no Authentik runs in this project, so accounts are made in Passbolt itself.");
  process.exit(0);
}

/** Authentik's own shell: an account for Passbolt that may read people and groups, and its token. */
const code = `
import json
from authentik.core.models import Token, TokenIntents, User, UserTypes
from guardian.shortcuts import assign_perm
name = "passbolt-accounts"
user, _ = User.objects.get_or_create(username=name, defaults={"name": "Passbolt (reads who has an account)", "type": UserTypes.SERVICE_ACCOUNT, "path": "service-accounts"})
for permission in ("authentik_core.view_user", "authentik_core.view_group"):
    # Newer Authentik versions hand a person's permissions out through a role of their own.
    if hasattr(user, "assign_perms_to_managed_role"):
        user.assign_perms_to_managed_role(permission)
    else:
        assign_perm(permission, user)
token, _ = Token.objects.get_or_create(identifier=name, defaults={"user": user, "intent": TokenIntents.INTENT_API, "expiring": False, "description": "Passbolt reads the people of its group"})
print("VIA_JSON " + json.dumps({"key": token.key}))
`;
const run = Bun.spawnSync(["docker", "exec", "-i", authentik, "ak", "shell"], {
  stdin: Buffer.from(`${code}\n`),
  stdout: "pipe",
  stderr: "pipe",
  timeout: 180_000,
});
const line = run.stdout
  .toString()
  .split("\n")
  .filter((l) => l.startsWith("VIA_JSON "))
  .pop();
if (!line) {
  console.error(
    `[passbolt] ERROR: Authentik runs, but its shell made no account for Passbolt (exit ${run.exitCode}): ${run.stderr.toString().trim().split("\n").slice(-3).join(" | ")}`,
  );
  process.exit(1);
}
const { key } = JSON.parse(line.slice("VIA_JSON ".length)) as { key: string };
await setEnv("PASSBOLT_ACCOUNTS_URL", `http://${authentik}:9000`);
await setEnv("PASSBOLT_ACCOUNTS_TOKEN", key);
ts(
  `✓ Accounts connected to Authentik: the people of its group ${envGet("PASSBOLT_ACCOUNTS_GROUP")} get an account in Passbolt.`,
);
