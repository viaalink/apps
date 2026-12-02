#!/usr/bin/env bun
/**
 * Package: openwebui
 * Purpose: make the first administrator when Open WebUI has no account at all,
 *          without a person. Open WebUI gives the administrator's rights to
 *          whoever gets the first account: with the sign-up form off that would
 *          be nobody (and nobody could ever sign in), and with Authentik in the
 *          project it would be whoever signs in first. So the first account is
 *          made here, from OPENWEBUI_ADMIN_EMAIL and OPENWEBUI_ADMIN_PASSWORD
 *          in .env. An installation that has an account is left alone.
 *          Needs only Docker on the machine: the account is made with Open
 *          WebUI's own code, in its own container.
 * Usage:   bun packages/openwebui/scripts/first-admin.ts   (from the project folder)
 * Called by: `via app setup openwebui` (app.yaml)
 * Exit:    0 when Open WebUI has an account, 1 otherwise.
 *
 * @module
 */
import { envGet, ts } from "./_setup-env.ts";

const container = `${envGet("CONTAINER_PREFIX")}openwebui`;
const email = envGet("OPENWEBUI_ADMIN_EMAIL").trim().toLowerCase();
const password = envGet("OPENWEBUI_ADMIN_PASSWORD");

// The values travel in the environment, never in the script text.
const python = `
import os
from open_webui.models.users import Users
from open_webui.models.auths import Auths
from open_webui.utils.auth import get_password_hash
if Users.has_users():
    print("VIA_RESULT exists")
elif not os.environ.get("SETUP_EMAIL") or not os.environ.get("SETUP_PASSWORD"):
    print("VIA_RESULT missing")
else:
    user = Auths.insert_new_auth(os.environ["SETUP_EMAIL"], get_password_hash(os.environ["SETUP_PASSWORD"]), "Admin", role="admin")
    print("VIA_RESULT made" if user else "VIA_RESULT refused")
`;
const run = Bun.spawnSync(
  ["docker", "exec", "-i", "-e", `SETUP_EMAIL=${email}`, "-e", `SETUP_PASSWORD=${password}`, container, "python3", "-"],
  { stdin: Buffer.from(python), stdout: "pipe", stderr: "pipe", timeout: 180_000 },
);
const result = /VIA_RESULT (\w+)/.exec(run.stdout.toString())?.[1] ?? "";
if (result === "exists") ts("✓ Open WebUI has an account already; the first administrator is not touched.");
else if (result === "made") ts(`✓ First administrator made: ${email} (password in .env as OPENWEBUI_ADMIN_PASSWORD)`);
else {
  console.error(
    result === "missing"
      ? "[openwebui] ERROR: Open WebUI has no account yet, and OPENWEBUI_ADMIN_EMAIL and OPENWEBUI_ADMIN_PASSWORD are not both in .env"
      : `[openwebui] ERROR: the first administrator was not made: ${run.stderr.toString().trim().split("\n").pop() ?? `exit ${run.exitCode}`}`,
  );
  process.exit(1);
}
