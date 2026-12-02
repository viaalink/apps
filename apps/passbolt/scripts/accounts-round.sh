#!/usr/bin/env bash
# Package: passbolt
# Purpose: one round of the accounts check, as Passbolt's container runs it every few
#          minutes (docker-compose.yaml) and as the package's test runs it. It reads the
#          settings the container's start script worked out, runs accounts-sync.php and
#          prints its last lines, so the container's log says what each round did.
#          A process of its own on purpose: read inside a ( ... ) part of another shell,
#          the settings file ends that part without a word.
# Usage:   bash /accounts/round.sh        (inside the container)
# Exit:    that of accounts-sync.php
set -o pipefail
# shellcheck disable=SC1091
. /etc/environment
php /accounts/sync.php 2>&1 | tail -n 3
