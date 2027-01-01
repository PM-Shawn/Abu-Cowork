#!/usr/bin/env bash
# W8 acceptance on a Linux server whose task environments are installed (envctl, or
# Docker with runsc or runc) and whose task image `abu-task:<version>` is loaded. Runs,
# from a checkout of this branch with `npm ci` done, as a user that may use the envctl
# socket or the Docker socket and write under /var/lib/abu/workspaces:
#   - the run service suite with real worker processes (queue, waits, reminders,
#     restart recovery, goals) on the local test environment;
#   - the same service on the real task environments: pause after a run and resume with
#     the files, an approval wait, a restart that leaves the environment running, a cut
#     off model request sent again, and memory reclaim with the writable layer kept.
# Usage: server/scripts/w8-linux-acceptance.sh <task image version>
set -euo pipefail

version="${1:?Give the task image version, as in abu-task:<version>}"
cd "$(dirname "$0")/../.."
[ "$(uname -s)" = Linux ] || { echo 'Run this on the Linux server' >&2; exit 1; }
[ -d /var/lib/abu/workspaces ] || { echo '/var/lib/abu/workspaces is missing' >&2; exit 1; }
mkdir -p .agent

ABU_TEST_IMAGE_VERSION="$version" npx vitest run \
  server/src/daemon/runs.environment.integration.test.ts \
  server/src/daemon/runs.integration.test.ts \
  server/src/daemon/jobRecords.test.ts \
  2>&1 | tee .agent/w8-linux-acceptance.log
echo "W8 acceptance passed; log: .agent/w8-linux-acceptance.log"
