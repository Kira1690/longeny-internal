#!/usr/bin/env bash
# One-time (and safe to repeat) install of the alert check on the dev box.
#   sudo infrastructure/ops/install-alerting.sh arn:aws:sns:ap-south-1:ACCOUNT:topic
# Also installs the model-access drop-in so ai-content signs with the instance role only.
set -euo pipefail
TOPIC="${1:?usage: install-alerting.sh <sns-topic-arn>}"
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

install -d -o ubuntu -g ubuntu /var/lib/longeny-alerts
printf 'ALERT_TOPIC_ARN=%s\n' "$TOPIC" > /etc/longeny-alerts.env
chmod 644 /etc/longeny-alerts.env

install -m 644 "$DIR/longeny-alert-check.service" /etc/systemd/system/
install -m 644 "$DIR/longeny-alert-check.timer" /etc/systemd/system/

install -d /etc/systemd/system/longeny-ai-content.service.d
cat > /etc/systemd/system/longeny-ai-content.service.d/aws-instance-role-only.conf <<'EOF'
[Service]
# The service must sign with the instance role, never with a key left in ~/.aws.
# Without this the SDK finds ~/.aws/credentials first and silently ignores the role.
Environment=AWS_SHARED_CREDENTIALS_FILE=/dev/null
Environment=AWS_CONFIG_FILE=/dev/null
EOF

systemctl daemon-reload
systemctl enable --now longeny-alert-check.timer
echo "installed. next run:"; systemctl list-timers longeny-alert-check.timer --no-pager | head -3
