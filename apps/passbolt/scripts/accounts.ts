#!/usr/bin/env bun
/**
 * Package: passbolt
 * Purpose: bring Passbolt's accounts in line with Authentik now, and say what changed.
 *          The first time, it makes the Authentik group (PASSBOLT_ACCOUNTS_GROUP) and
 *          puts in it everybody Authentik knows who already has an account in Passbolt,
 *          and the first administrator, so tying the two closes nobody's account by
 *          surprise. After that the group is yours: add a person to it in Authentik and
 *          they get an account here; take them out and their account is suspended.
 *          The same check runs inside Passbolt every few minutes (docker-compose.yaml).
 * Usage:   bun packages/passbolt/scripts/accounts.ts   (from the project folder)
 * Called by: app.yaml (setup step), `just passbolt-accounts`
 * Exit:    0 when in line or not connected, 1 when Authentik or Passbolt refused.
 *
 * @module
 */
import { spawnSync } from "node:child_process";
import { php } from "./_passbolt.ts";
import { envGet, passboltContainer, running, ts } from "./_setup-env.ts";

const container = passboltContainer();
const group = envGet("PASSBOLT_ACCOUNTS_GROUP");
if (!envGet("PASSBOLT_ACCOUNTS_TOKEN") || !envGet("PASSBOLT_ACCOUNTS_URL")) {
  ts("Accounts are made in Passbolt itself: no Authentik is connected.");
  process.exit(0);
}
function fail(message: string): never {
  console.error(`[passbolt] ERROR: ${message}`);
  process.exit(1);
}
if (!/^[\w .-]{1,80}$/.test(group)) fail(`PASSBOLT_ACCOUNTS_GROUP "${group}" is not a group name.`);

// The group, the first time: made here, with the people who have an account already.
const authentik = `${envGet("CONTAINER_PREFIX")}authentik`;
if (running(authentik)) {
  const known = php(
    container,
    `
$list = [];
foreach ($tables->get('Users')->find()->where(['deleted' => false])->all() as $user) { $list[] = strtolower($user->username); }
echo "\\nRESULT " . json_encode($list) . "\\n";
`,
  );
  const listed = /^RESULT (\[.*\])$/m.exec(known.out)?.[1];
  if (!known.ok || !listed) fail(`Passbolt did not say which accounts it has:\n${known.out.slice(-400)}`);
  const emails = [
    ...new Set([...(JSON.parse(listed) as string[]), envGet("PASSBOLT_ADMIN_EMAIL").trim().toLowerCase()]),
  ].filter(Boolean);
  const code = `
import json
from authentik.core.models import Group, User
group, made = Group.objects.get_or_create(name=${JSON.stringify(group)})
added = []
if made:
    for email in ${JSON.stringify(emails)}:
        for user in User.objects.filter(email__iexact=email, is_active=True):
            group.users.add(user)
            added.append(email)
print("VIA_JSON " + json.dumps({"made": made, "added": added}))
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
  if (!line)
    fail(`Authentik's shell did not make the group ${group}: ${run.stderr.toString().trim().split("\n").pop() ?? ""}`);
  const said = JSON.parse(line.slice("VIA_JSON ".length)) as { made: boolean; added: string[] };
  if (said.made) {
    ts(`✓ Authentik has a new group "${group}": its people get an account in Passbolt.`);
    if (said.added.length) ts(`  Put in it, because they have an account here already: ${said.added.join(", ")}`);
    const without = emails.filter(
      (e) => !said.added.includes(e) && e !== envGet("PASSBOLT_ADMIN_EMAIL").trim().toLowerCase(),
    );
    if (without.length)
      ts(
        `  Not known in Authentik, so their account here is suspended now: ${without.join(", ")}. Make them a person in Authentik and add them to the group to give it back.`,
      );
  }
}

/** One round, started the way the container starts it: a shell of its own, no settings handed in. */
function spawnRound(name: string): { ok: boolean; out: string } {
  const ran = spawnSync("docker", ["exec", name, "bash", "/accounts/round.sh"], { encoding: "utf8", timeout: 300_000 });
  return { ok: ran.status === 0, out: `${ran.stdout ?? ""}${ran.stderr ?? ""}`.trim() };
}

interface Result {
  connected: boolean;
  error?: string;
  people?: number;
  registered?: string[];
  suspended?: string[];
  restored?: string[];
  kept?: string[];
  failed?: string[];
}
// The same round the container runs every few minutes.
const run = spawnRound(container);
const line = /^ACCOUNTS (\{.*\})$/m.exec(run.out)?.[1];
if (!line) fail(`the accounts check did not run in ${container}:\n${run.out.split("\n").slice(-6).join("\n")}`);
const result = JSON.parse(line) as Result;
if (result.error)
  fail(
    `${result.error}\n${run.out
      .split("\n")
      .filter((l) => /Authentik answered/.test(l))
      .join("\n")}`,
  );
const names = (list?: string[]): string => (list?.length ? list.join(", ") : "");
ts(`✓ Accounts are in line with Authentik's group "${group}" (${result.people} people).`);
if (names(result.registered)) ts(`  New account, setup link mailed: ${names(result.registered)}`);
if (names(result.restored)) ts(`  Can sign in again: ${names(result.restored)}`);
if (names(result.suspended)) ts(`  Suspended (not in the group any more): ${names(result.suspended)}`);
if (names(result.kept)) ts(`  Not in the group, kept because Passbolt needs an administrator: ${names(result.kept)}`);
if (names(result.failed)) fail(`Passbolt refused to register: ${names(result.failed)}`);
