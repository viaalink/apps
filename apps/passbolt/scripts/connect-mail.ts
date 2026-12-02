#!/usr/bin/env bun
/**
 * Package: passbolt
 * Purpose: give Passbolt a way to send mail, without a person. Passbolt invites
 *          people and recovers accounts by mail. When .env names no SMTP relay
 *          (PASSBOLT_SMTP_HOST is empty), this step looks for a mail app in the
 *          project and writes its settings to .env:
 *            1. Postal: a credential named "passbolt" is made on Postal's mail
 *               server, and Passbolt sends through Postal's SMTP container.
 *            2. Mailpit: Passbolt sends to Mailpit, which shows the mail in its
 *               inbox and delivers nothing.
 *          With neither, nothing changes: Passbolt starts without mail and the
 *          setup step prints the first administrator's link instead.
 *          A relay that .env already names is kept. To have this step choose
 *          again, empty PASSBOLT_SMTP_HOST.
 * Usage:   bun packages/passbolt/scripts/connect-mail.ts   (from the project folder)
 * Called by: app.yaml (prepare step), before every start.
 * Exit:    0 always but for a Postal that runs and refuses to make the credential.
 *
 * @module
 */
import { randomBytes } from "node:crypto";
import { envGet, fromEnvFile, running, setEnv, ts } from "./_setup-env.ts";

const prefix = envGet("CONTAINER_PREFIX");

const named = fromEnvFile("PASSBOLT_SMTP_HOST");
if (named) {
  ts(`Mail: ${named}:${fromEnvFile("PASSBOLT_SMTP_PORT")} from .env, sender ${fromEnvFile("PASSBOLT_SMTP_FROM")}.`);
  process.exit(0);
}

async function write(settings: Record<string, string>): Promise<void> {
  for (const [key, value] of Object.entries(settings)) await setEnv(key, value);
}

/**
 * Postal: its console makes (or finds) the credential. The mail server is the one the
 * project's own mail settings name (organisation/server), else the first Postal has.
 */
async function postal(): Promise<boolean> {
  const web = `${prefix}postal-web`;
  const smtp = `${prefix}postal-smtp`;
  if (!running(web) || !running(smtp)) return false;
  const ruby = `
wanted = ENV["MAIL_SERVER"].to_s
server = nil
if wanted.include?("/")
  org, name = wanted.split("/", 2)
  server = Organization.find_by(permalink: org)&.servers&.find_by(permalink: name)
end
server ||= Server.order(:id).first
mark = ENV["MAIL_MARK"]
if server.nil?
  puts "#{mark} none"
else
  credential = server.credentials.find_by(name: "passbolt", type: "SMTP") || server.credentials.create!(name: "passbolt", type: "SMTP")
  domains = (server.domains.to_a + server.organization.domains.to_a).select { |d| d.verified_at }.map(&:name).uniq
  puts "#{mark} key=#{credential.key} user=#{server.organization.permalink}/#{server.permalink} domains=#{domains.join(",")}"
end
`;
  // The console repeats what it is given: the answer is the line that starts with a word made here.
  const mark = `MAIL_${randomBytes(6).toString("hex")}`;
  const run = Bun.spawnSync(
    [
      "docker",
      "exec",
      "-i",
      "-e",
      `MAIL_SERVER=${envGet("MAIL_GATEWAY_SMTP_USERNAME")}`,
      "-e",
      `MAIL_MARK=${mark}`,
      web,
      "postal",
      "console",
    ],
    { stdin: Buffer.from(`${ruby}\nexit\n`), stdout: "pipe", stderr: "pipe", timeout: 180_000 },
  );
  const said = run.stdout.toString() + run.stderr.toString();
  const result = new RegExp(`^${mark} (none|key=(\\S+) user=(\\S+) domains=(\\S*))`, "m").exec(said);
  if (!result) {
    console.error(
      `[passbolt] ERROR: Postal runs, but its console did not make a credential for Passbolt:\n${said.trim().split("\n").slice(-6).join("\n")}`,
    );
    process.exit(1);
  }
  if (result[1] === "none") {
    ts("Postal runs but has no mail server yet. Make one in Postal, then start Passbolt again.");
    return false;
  }
  const [, , key, user, domainList] = result as unknown as [string, string, string, string, string];
  const domains = domainList.split(",").filter(Boolean);
  // The sender must be on a domain Postal sends for: the one .env names when it is, else the
  // project's own default sender, else an address on Postal's first domain.
  const current = fromEnvFile("PASSBOLT_SMTP_FROM");
  const sender = domains.includes(current.split("@")[1] ?? "")
    ? current
    : envGet("MAIL_DEFAULT_FROM") || (domains[0] ? `passbolt@${domains[0]}` : current);
  await write({
    PASSBOLT_SMTP_HOST: smtp,
    PASSBOLT_SMTP_PORT: "25",
    PASSBOLT_SMTP_USER: user,
    PASSBOLT_SMTP_PASSWORD: key,
    PASSBOLT_SMTP_TLS: "false",
    PASSBOLT_SMTP_FROM: sender,
  });
  ts(`✓ Mail connected to Postal: ${smtp}:25, credential "passbolt" on ${user}, sender ${sender}.`);
  if (!domains.includes(sender.split("@")[1] ?? ""))
    ts(
      `  Postal's mail server has no verified domain for that sender (it has: ${domains.join(", ") || "none"}), and Postal refuses a sender it does not know: set PASSBOLT_SMTP_FROM in .env.`,
    );
  return true;
}

async function mailpit(): Promise<boolean> {
  const name = `${prefix}mailpit`;
  if (!running(name)) return false;
  await write({ PASSBOLT_SMTP_HOST: name, PASSBOLT_SMTP_PORT: "1025", PASSBOLT_SMTP_TLS: "false" });
  ts(`✓ Mail connected to Mailpit: ${name}:1025. Mailpit shows the mail in its inbox and delivers nothing.`);
  return true;
}

if (!(await postal()) && !(await mailpit()))
  ts(
    "Mail is not connected: no Postal or Mailpit runs in this project and .env names no relay (PASSBOLT_SMTP_HOST). Passbolt starts without mail.",
  );
