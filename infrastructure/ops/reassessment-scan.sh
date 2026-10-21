#!/usr/bin/env bash
# Kept so a unit already installed with this path keeps working. The client is internal-job.sh.
exec "$(dirname "${BASH_SOURCE[0]}")/internal-job.sh" reassessment-scan "$@"
