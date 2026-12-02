/**
 * Package: passbolt
 * Purpose: talk to the running Passbolt from the project: run one of its own
 *          `cake passbolt` commands, or a piece of PHP with Passbolt's classes
 *          loaded. Both run inside the container as the user Passbolt runs as,
 *          with the settings its start script worked out (the fingerprint of
 *          the server key among them).
 *          Plain Node code, and the container is named by the caller: the
 *          setup steps (run by Bun in the project) and the package's tests
 *          (the browser proof runs under Node) use the same calls.
 * Used by: setup.ts, setup-link.ts, tests/
 *
 * @module
 */
import { spawnSync } from "node:child_process";

/** The image keeps what its start script worked out in this file; a command needs it too. */
const WITH_SETTINGS = "source /etc/environment; ";

export interface Ran {
  ok: boolean;
  out: string;
}

/** Run a shell line inside the container; `args` arrive there as "$@". */
export function inside(
  container: string,
  shell: string,
  args: string[] = [],
  stdin = "",
  env: Record<string, string> = {},
): Ran {
  const flags = Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
  const run = spawnSync(
    "docker",
    ["exec", "-i", ...flags, container, "bash", "-c", WITH_SETTINGS + shell, "--", ...args],
    { input: stdin, encoding: "utf8", timeout: 300_000, maxBuffer: 16 * 1024 * 1024 },
  );
  return { ok: run.status === 0, out: `${run.stdout ?? ""}${run.stderr ?? ""}`.trim() };
}

/** Run `cake passbolt <command> ...` inside Passbolt. */
export function cake(container: string, ...args: string[]): Ran {
  return inside(container, '/usr/share/php/passbolt/bin/cake passbolt "$@"', args);
}

const HEAD = `<?php
chdir('/usr/share/php/passbolt');
require '/etc/passbolt/requirements.php';
require 'vendor/autoload.php';
include '/etc/passbolt/bootstrap.php';
$app = new \\App\\Application('/etc/passbolt');
$app->bootstrap();
$app->pluginBootstrap();
$tables = \\Cake\\ORM\\TableRegistry::getTableLocator();
$input = json_decode(getenv('VIA_INPUT') ?: '{}', true);
`;

/**
 * Run PHP (without the opening tag) inside Passbolt, with its classes loaded: `$tables` finds a
 * table, `input` arrives as the array $input.
 */
export function php(container: string, body: string, input: unknown = {}): Ran {
  return inside(container, "php", [], HEAD + body, { VIA_INPUT: JSON.stringify(input) });
}

export interface Account {
  /** Passbolt's base address, as it writes it into links. */
  base: string;
  /** How many administrators Passbolt has, finished or not. */
  admins: number;
  exists: boolean;
  id?: string;
  /** True once the person finished the setup in a browser. */
  active?: boolean;
  role?: string;
  /** The setup token that still works, when there is one. */
  token?: string | null;
}

/**
 * What Passbolt knows of the account with this address. With `fresh`, an account whose setup
 * is not finished gets a new setup token; the older ones stop working.
 */
export function account(container: string, email: string, fresh = false): Account | string {
  const run = php(
    container,
    `
$users = $tables->get('Users');
$tokens = $tables->get('AuthenticationTokens');
$out = [
  'base' => rtrim(\\Cake\\Routing\\Router::url('/', true), '/'),
  'admins' => $users->find()->contain(['Roles'])->where(['Roles.name' => 'admin', 'Users.deleted' => false])->count(),
  'exists' => false,
];
$user = $input['email'] === '' ? null
  : $users->find()->contain(['Roles'])->where(['Users.username' => $input['email'], 'Users.deleted' => false])->first();
if ($user) {
  $out['exists'] = true;
  $out['id'] = $user->id;
  $out['active'] = (bool)$user->active;
  $out['role'] = $user->role->name;
  $open = ['user_id' => $user->id, 'type' => 'register', 'active' => true];
  if ($input['fresh'] && !$user->active) {
    $tokens->updateAll(['active' => false], $open);
    $out['token'] = $tokens->generate($user->id, 'register')->token;
  } else {
    $token = $tokens->find()->where($open)->orderByDesc('created')->first();
    $out['token'] = $token && !$token->isExpired() ? $token->token : null;
  }
}
echo "\\nRESULT " . json_encode($out) . "\\n";
`,
    { email, fresh },
  );
  const line = /^RESULT (\{.*\})$/m.exec(run.out)?.[1];
  if (!run.ok || !line)
    return run.out
      .replace(/<[^>]*>/g, "")
      .split("\n")
      .filter((l) => l.trim())
      .slice(0, 6)
      .join("\n");
  return JSON.parse(line) as Account;
}

/** The link a person opens to finish the setup of their account. */
export const setupLink = (base: string, id: string, token: string): string => `${base}/setup/start/${id}/${token}`;
