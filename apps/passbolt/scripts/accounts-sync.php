<?php
/**
 * Package: passbolt
 * Purpose: Authentik decides who has an account in Passbolt. The people in one Authentik
 *          group (ACCOUNTS_GROUP) are the people of this Passbolt:
 *            - somebody in the group without an account is registered with Passbolt's own
 *              `register_user` command, which mails them their setup link;
 *            - somebody who left the group, or was switched off in Authentik, is suspended
 *              with Passbolt's own function for that: they cannot sign in any more, and
 *              nothing of theirs is deleted;
 *            - somebody suspended who is in the group again can sign in again.
 *          Nobody is ever deleted: Passbolt wants a person to say who takes over what a
 *          deleted account shared. The first administrator (ACCOUNTS_KEEP) and the last
 *          working administrator are never suspended. When Authentik does not answer, or
 *          has no such group, nothing changes.
 *          Runs inside Passbolt's container: at every setup and every few minutes
 *          (docker-compose.yaml). Without ACCOUNTS_URL and ACCOUNTS_TOKEN it does nothing.
 * Usage:   php /accounts/sync.php            (inside the container)
 * Output:  a last line `ACCOUNTS {...}` with what it did.
 * Exit:    0 when it ran or had nothing to do, 1 when Authentik or Passbolt refused.
 */

$url = rtrim((string)getenv('ACCOUNTS_URL'), '/');
$token = (string)getenv('ACCOUNTS_TOKEN');
$group = (string)getenv('ACCOUNTS_GROUP');
$keep = strtolower(trim((string)getenv('ACCOUNTS_KEEP')));

function done(array $result, int $code = 0): never
{
    echo "\nACCOUNTS " . json_encode($result) . "\n";
    exit($code);
}

if ($url === '' || $token === '' || $group === '') {
    done(['connected' => false]);
}

/** One GET at Authentik's API; null when it did not answer with JSON and 200. */
function ask(string $address, string $token): ?array
{
    $context = stream_context_create(['http' => [
        'method' => 'GET',
        'header' => "Authorization: Bearer $token\r\nAccept: application/json\r\n",
        'timeout' => 20,
        'ignore_errors' => true,
    ]]);
    $body = @file_get_contents($address, false, $context);
    $status = isset($http_response_header[0]) ? (int)(explode(' ', $http_response_header[0])[1] ?? 0) : 0;
    if ($body === false || $status !== 200) {
        fwrite(STDERR, "Authentik answered HTTP $status for " . parse_url($address, PHP_URL_PATH) . "\n");

        return null;
    }
    $data = json_decode($body, true);

    return is_array($data) ? $data : null;
}

// 1. Who is in the group, according to Authentik.
$found = ask("$url/api/v3/core/groups/?name=" . rawurlencode($group) . '&include_users=false', $token);
if ($found === null) {
    done(['connected' => true, 'error' => 'Authentik did not answer; nothing changed'], 1);
}
if (count($found['results'] ?? []) === 0) {
    done(['connected' => true, 'error' => "Authentik has no group named $group; nothing changed"], 1);
}
$wanted = [];
for ($page = 1; $page <= 200; $page++) {
    $list = ask(
        "$url/api/v3/core/users/?groups_by_name=" . rawurlencode($group)
        . "&is_active=true&page_size=100&page=$page",
        $token,
    );
    if ($list === null) {
        done(['connected' => true, 'error' => 'Authentik did not list the people of the group; nothing changed'], 1);
    }
    foreach ($list['results'] ?? [] as $person) {
        $email = strtolower(trim((string)($person['email'] ?? '')));
        // A service account is a program, not a person.
        if ($email === '' || !filter_var($email, FILTER_VALIDATE_EMAIL) || ($person['type'] ?? '') === 'service_account') {
            continue;
        }
        $name = trim((string)($person['name'] ?? '')) ?: (string)($person['username'] ?? $email);
        $parts = preg_split('/\s+/', $name, 2);
        $wanted[$email] = ['first' => $parts[0], 'last' => $parts[1] ?? $parts[0]];
    }
    if (empty($list['pagination']['next'])) {
        break;
    }
}

// 2. Passbolt, with its own classes.
chdir('/usr/share/php/passbolt');
require '/etc/passbolt/requirements.php';
require 'vendor/autoload.php';
include '/etc/passbolt/bootstrap.php';
$app = new \App\Application('/etc/passbolt');
$app->bootstrap();
$app->pluginBootstrap();
$tables = \Cake\ORM\TableRegistry::getTableLocator();
/** @var \App\Model\Table\UsersTable $users */
$users = $tables->get('Users');
$tokens = $tables->get('AuthenticationTokens');

$have = [];
foreach ($users->find()->contain(['Roles'])->where(['Users.deleted' => false])->all() as $user) {
    $have[strtolower($user->username)] = $user;
}
$workingAdmins = 0;
foreach ($have as $user) {
    if ($user->role->name === 'admin' && $user->active && $user->disabled === null) {
        $workingAdmins++;
    }
}

$result = ['connected' => true, 'group' => $group, 'people' => count($wanted),
    'registered' => [], 'suspended' => [], 'restored' => [], 'kept' => [], 'failed' => []];

foreach ($wanted as $email => $name) {
    $user = $have[$email] ?? null;
    if ($user === null) {
        $command = '/usr/share/php/passbolt/bin/cake passbolt register_user -r user'
            . ' -u ' . escapeshellarg($email)
            . ' -f ' . escapeshellarg($name['first'])
            . ' -l ' . escapeshellarg($name['last']) . ' 2>&1';
        exec($command, $said, $code);
        if ($code === 0 && $users->find()->where(['username' => $email, 'deleted' => false])->count() === 1) {
            $result['registered'][] = $email;
        } else {
            $result['failed'][] = $email;
            fwrite(STDERR, "register_user refused $email: " . implode(' ', array_slice($said, -3)) . "\n");
        }
        $said = [];
    } elseif ($user->disabled !== null) {
        $users->updateAll(['disabled' => null, 'modified' => \Cake\I18n\DateTime::now()], ['id' => $user->id]);
        $result['restored'][] = $email;
    }
}

foreach ($have as $email => $user) {
    if (isset($wanted[$email]) || $user->disabled !== null) {
        continue;
    }
    $isWorkingAdmin = $user->role->name === 'admin' && $user->active;
    if ($email === $keep || ($isWorkingAdmin && $workingAdmins <= 1)) {
        $result['kept'][] = $email;
        continue;
    }
    // Passbolt's own function: the account is closed from now on, and the passwords the
    // person could read are marked as ones to change (where Passbolt has that switched on).
    $changes = $users->disableUser($user);
    $tokens->updateAll(['active' => false], ['user_id' => $user->id, 'type' => 'refresh_token', 'active' => true]);
    try {
        $expire = $app->getContainer()->get(\App\Service\Resources\ResourcesExpireResourcesServiceInterface::class);
        $expire->expireResourcesForSecrets($changes->getDeletedEntities(\App\Model\Entity\Secret::class));
    } catch (\Throwable $e) {
        // Marking passwords is an extra; the account is closed either way.
    }
    if ($isWorkingAdmin) {
        $workingAdmins--;
    }
    $result['suspended'][] = $email;
}

done($result, count($result['failed']) ? 1 : 0);
