#!/usr/bin/env bash
#
# Secrets scan (V-W14-2, docs/38 "Secrets scan"). Usable in CI; exits 1 on any finding that is not
# allowlisted (scripts/security-scan.allow, each entry carries its reason).
#
#   scripts/security-scan.sh            # tracked files + sensitive file names + .gitignore coverage
#   scripts/security-scan.sh --history  # also scans git history of every branch (-G, diffs only)
#   scripts/security-scan.sh --seed-test  # also runs the production seed-guard test (needs Postgres)
#
# NEVER prints a secret value. A hit is reported as  file:line  and the NAME of the pattern; history
# hits as commit and file. No network, no AWS, no credential is read (the working-tree .env is only
# tested for being ignored, never opened).
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
HISTORY=0; SEED_TEST=0
for a in "$@"; do case "$a" in --history) HISTORY=1 ;; --seed-test) SEED_TEST=1 ;; esac; done
ALLOW=scripts/security-scan.allow
FINDINGS=0; ALLOWED=0

red() { printf '\033[31m%s\033[0m\n' "$*"; }
note() { printf '  %s\n' "$*"; }

# allowed <path> <pattern-name>  -> 0 when an allowlist entry covers it
allowed() {
  local path=$1 name=$2 re pat
  while IFS=$'\t' read -r re pat _; do
    [[ -z "$re" || "$re" == \#* ]] && continue
    [[ "$name" =~ ^($pat)$ ]] && [[ "$path" =~ $re ]] && return 0
  done < "$ALLOW"
  return 1
}

# report <name> <path:line>...  (reads "path:line" on stdin)
report() {
  local name=$1 path rest hits=0 ok=0
  while IFS=: read -r path rest; do
    [[ -z "$path" ]] && continue
    if allowed "$path" "$name"; then ok=$((ok + 1)); continue; fi
    red "  FINDING [$name] $path:$rest"; hits=$((hits + 1))
  done
  FINDINGS=$((FINDINGS + hits)); ALLOWED=$((ALLOWED + ok))
  [[ $ok -gt 0 ]] && note "($ok allowed hit(s) of [$name], see scripts/security-scan.allow)"
  return 0
}

echo "== 1. tracked files that should never be tracked"
git ls-files | grep -iE '(^|/)\.env($|\.)|\.pem$|\.key$|(^|/)id_(rsa|dsa|ecdsa|ed25519)|\.p12$|\.pfx$|\.jks$|tfstate|\.tfplan$|(^|/)credentials\.json$|(^|/)\.aws/' \
  | grep -vE '(^|/)\.env\.example$' | sed 's/$/:1/' | report tracked-sensitive-file

echo "== 2. secrets files are ignored where they could appear"
for f in .env .env.local; do
  git check-ignore -q --no-index "$f" && note "ignored: $f" || { red "  FINDING [gitignore] $f is not ignored"; FINDINGS=$((FINDINGS + 1)); }
done
GAPS=""
for f in .env.production foo.pem id_rsa key.key x.tfstate x.tfstate.backup x.tfplan credentials.json; do
  git check-ignore -q --no-index "$f" || GAPS="$GAPS $f"
done
[[ -n "$GAPS" ]] && note "NOTE (G183): not covered by .gitignore:$GAPS . Proposed lines: .env.* (except .env.example) *.pem *.key id_rsa* *.tfstate* *.tfplan credentials.json"
if git ls-files --error-unmatch .env >/dev/null 2>&1; then red "  FINDING [tracked-env] .env is tracked"; FINDINGS=$((FINDINGS + 1)); fi

echo "== 3. high-risk patterns in tracked files (file:line and pattern name only)"
scan() { # scan <name> <ERE> [extra grep -v filter]
  local name=$1 re=$2 filter=${3:-}
  if [[ -n "$filter" ]]; then
    git grep -nIE -e "$re" -- . ':!bun.lock' ':!*.lock' | grep -vE "$filter" | cut -d: -f1,2 | report "$name"
  else
    git grep -nIE -e "$re" -- . ':!bun.lock' ':!*.lock' | cut -d: -f1,2 | report "$name"
  fi
}
scan aws-access-key '(AKIA|ASIA)[0-9A-Z]{16}'
scan aws-secret-key "aws_secret_access_key['\"]?[[:space:]]*[:=][[:space:]]*['\"]?[A-Za-z0-9/+=]{40}"
scan private-key '-----BEGIN ((RSA|EC|OPENSSH|DSA|PGP|ENCRYPTED) )?PRIVATE KEY'
scan stripe-live-key '(sk|rk)_live_[0-9A-Za-z]{10,}'
scan stripe-webhook-secret 'whsec_[0-9A-Za-z]{16,}'
scan slack-token 'xox[abprs]-[0-9A-Za-z-]{10,}'
scan github-token '(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})'
scan google-api-key 'AIza[0-9A-Za-z_-]{35}'
scan jwt-literal 'eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}'
# A secret-named variable set to a literal of 12+ characters. References (env, config, $VAR, ${}),
# placeholders and empty values are not literals.
scan secret-assignment "(HMAC_SECRET|JWT_[A-Z_]*SECRET|ENCRYPTION_KEY|SECRET_KEY|CLIENT_SECRET|API_KEY|AUTH_TOKEN|POSTGRES_PASSWORD)[[:space:]]*[=:][[:space:]]*['\"]?[A-Za-z0-9/+=_.!@#%^&*-]{12,}" \
  'process\.env|Bun\.env|config\.|\$\{|\$[A-Z_]|z\.string|<[a-z-]+>|change-me|your[-_]|generate|example|placeholder|(^|:)\.env\.example:|test_|_test|\.md:'
# The one committed development credential must stay in seed and tests (docs/38).
scan published-credential 'SuperAdmin123|Admin123!@#'

if [[ $SEED_TEST -eq 1 ]]; then
  echo "== 4. production refuses the published credential"
  if bun test apps/auth-service/test/seed-guard.test.ts >/dev/null 2>&1; then note "ok: apps/auth-service/test/seed-guard.test.ts passes (NODE_ENV=production seeds no test account)"
  else red "  FINDING [seed-guard] the production seed guard test fails"; FINDINGS=$((FINDINGS + 1)); fi
fi

if [[ $HISTORY -eq 1 ]]; then
  echo "== 5. history of every branch (diffs, pickaxe -G; commit and file only)"
  hist() { # hist <name> <ERE>
    local name=$1 re=$2 out
    out=$(git log --all -G"$re" --name-only --format='commit %h' -- . ':!bun.lock' 2>/dev/null)
    [[ -z "$out" ]] && { note "clean: $name"; return; }
    local commit=""
    while IFS= read -r line; do
      [[ -z "$line" ]] && continue
      if [[ "$line" == commit\ * ]]; then commit=${line#commit }; continue; fi
      if allowed "$line" "$name"; then ALLOWED=$((ALLOWED + 1)); continue; fi
      red "  FINDING [history:$name] $commit $line"; FINDINGS=$((FINDINGS + 1))
    done <<< "$out"
  }
  hist aws-access-key '(AKIA|ASIA)[0-9A-Z]{16}'
  hist aws-secret-key 'aws_secret_access_key'
  hist private-key 'BEGIN ((RSA|EC|OPENSSH|DSA|PGP|ENCRYPTED) )?PRIVATE KEY'
  hist stripe-live-key '(sk|rk)_live_[0-9A-Za-z]{10,}'
  hist stripe-webhook-secret 'whsec_[0-9A-Za-z]{16,}'
  hist github-token '(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})'
  hist google-api-key 'AIza[0-9A-Za-z_-]{35}'
  bad=$(git log --all --diff-filter=A --name-only --format= | grep -iE '(^|/)\.env($|\.)|\.pem$|\.key$|id_rsa|\.p12$|\.pfx$' | grep -vE '\.env\.example$' | sort -u)
  if [[ -n "$bad" ]]; then
    while IFS= read -r f; do red "  FINDING [history:sensitive-file] $f was added at some point"; FINDINGS=$((FINDINGS + 1)); done <<< "$bad"
  else note "clean: no key/env file was ever added"; fi
fi

echo
if [[ $FINDINGS -gt 0 ]]; then red "security-scan: $FINDINGS finding(s) ($ALLOWED allowed)"; exit 1; fi
echo "security-scan: clean ($ALLOWED allowed hit(s), every one listed with its reason in scripts/security-scan.allow)"
