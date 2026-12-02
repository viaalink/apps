#!/usr/bin/env bun
/**
 * Package: authentik
 * Purpose: say, for one person in Authentik, whether their e-mail address is
 *          verified. Apps that tie a sign-in to an account they already have by
 *          e-mail address (oidc-client.ts --verified-email) are told so from this:
 *          the attribute email_verified on the person's account. Without it an
 *          address counts as not verified. Set it for a person whose address
 *          you know is theirs: an account you made yourself, with the address
 *          they gave you.
 *          Works through Authentik's own shell in its container, so it needs
 *          no API token. Safe to repeat.
 * Usage:   bun packages/authentik/scripts/user-email-verified.ts <username> yes|no|show [--if-unset] [--wait]
 *          yes          the address is verified
 *          no           it is not (written down as "no", so a later setup leaves it)
 *          show         print what the account says, change nothing
 *          --if-unset   with yes or no: only for an account that says nothing yet
 *          --wait       wait up to three minutes for the account (Authentik makes its first
 *                       administrator a little after its first start)
 * Called by: app.yaml (setup step, for the first administrator), `just authentik-user-verified`
 * Exit:    0 when done, 1 when Authentik has no such person or did not answer.
 *
 * @module
 */
import { envGet, ts } from "./_setup-env.ts";

export interface Asked {
  username: string;
  action: "yes" | "no" | "show";
  ifUnset: boolean;
  wait: boolean;
}

/** What the command line asks, or null when it is not a valid call. */
export function parseArgs(argv: string[]): Asked | null {
  const flags = argv.filter((a) => a.startsWith("--"));
  const [username, action, ...rest] = argv.filter((a) => !a.startsWith("--"));
  if (!username || rest.length || (action !== "yes" && action !== "no" && action !== "show")) return null;
  if (flags.some((flag) => flag !== "--if-unset" && flag !== "--wait")) return null;
  // Authentik's own rule for a username: letters, digits and @ . + - _
  if (!/^[\w.@+-]{1,150}$/.test(username)) return null;
  return { username, action, ifUnset: flags.includes("--if-unset"), wait: flags.includes("--wait") };
}

/** The lines for Authentik's shell; its answer is a last line `VIA_JSON {...}`. */
export function shellCode(asked: Asked): string {
  const wanted = asked.action === "show" ? "None" : asked.action === "yes" ? "True" : "False";
  return `
import json
import time
from authentik.core.models import User
user = None
for _ in range(${asked.wait ? 90 : 1}):
    user = User.objects.filter(username=${JSON.stringify(asked.username)}).first()
    if user is not None or ${asked.wait ? "False" : "True"}:
        break
    time.sleep(2)
wanted = ${wanted}
only_unset = ${asked.ifUnset ? "True" : "False"}
if user is None:
    print("VIA_JSON " + json.dumps({"found": False}))
else:
    before = user.attributes.get("email_verified")
    changed = False
    if wanted is not None and before is not wanted and not (only_unset and before is not None):
        user.attributes["email_verified"] = wanted
        user.save()
        changed = True
    print("VIA_JSON " + json.dumps({"found": True, "email": user.email, "before": before, "now": user.attributes.get("email_verified"), "changed": changed}))
`;
}

export interface Answer {
  found: boolean;
  email?: string;
  before?: unknown;
  now?: unknown;
  changed?: boolean;
}

/** One line for the person who ran it. */
export function report(asked: Asked, answer: Answer): string {
  const says = (value: unknown): string =>
    value === true ? "verified" : value === false ? "not verified" : "not verified (the account says nothing)";
  const who = `${asked.username} (${answer.email || "no address"})`;
  if (asked.action === "show") return `${who}: ${says(answer.now)}`;
  return answer.changed
    ? `✓ ${who}: ${says(answer.now)}; was: ${says(answer.before)}`
    : `✓ ${who}: ${says(answer.now)} already`;
}

if (import.meta.main) {
  const asked = parseArgs(process.argv.slice(2));
  if (!asked) {
    console.error("Usage: bun user-email-verified.ts <username> yes|no|show [--if-unset] [--wait]");
    process.exit(1);
  }
  const container = `${envGet("CONTAINER_PREFIX")}authentik`;
  const run = Bun.spawnSync(["docker", "exec", "-i", container, "ak", "shell"], {
    stdin: Buffer.from(`${shellCode(asked)}\n`),
    stdout: "pipe",
    stderr: "pipe",
  });
  const line = run.stdout
    .toString()
    .split("\n")
    .filter((l) => l.startsWith("VIA_JSON "))
    .pop();
  if (!line) {
    console.error(
      `[authentik] ERROR: Authentik's shell gave no answer (exit ${run.exitCode}): ${run.stderr.toString().trim().split("\n").pop() ?? ""}`,
    );
    process.exit(1);
  }
  const answer = JSON.parse(line.slice("VIA_JSON ".length)) as Answer;
  if (!answer.found) {
    console.error(`[authentik] ERROR: Authentik has nobody named ${asked.username}.`);
    process.exit(1);
  }
  ts(report(asked, answer));
}
