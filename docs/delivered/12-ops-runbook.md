# Operations Runbook

Day-to-day commands for managing the LONGENY backend on EC2 `13.126.33.146`.

---

## Quick Reference

| What | Command |
|------|---------|
| Check all services | `systemctl status longeny-gateway longeny-auth longeny-user-provider` |
| Restart gateway | `sudo systemctl restart longeny-gateway` |
| View gateway logs | `journalctl -u longeny-gateway -f` |
| Health check | `curl http://13.126.33.146:4001/health` |
| Swagger UI | `http://13.126.33.146:4001/docs` |

---

## SSH Access

```bash
ssh -i pemKey/longeny.pem ubuntu@13.126.33.146
```

---

## Service Management

All three services run as systemd units. Startup order: auth → user-provider → gateway.

```bash
# Status
sudo systemctl status longeny-auth
sudo systemctl status longeny-user-provider
sudo systemctl status longeny-gateway

# Restart individual service
sudo systemctl restart longeny-auth
sudo systemctl restart longeny-user-provider
sudo systemctl restart longeny-gateway

# Restart all (in order)
sudo systemctl restart longeny-auth longeny-user-provider longeny-gateway

# Stop / Start
sudo systemctl stop longeny-gateway
sudo systemctl start longeny-gateway
```

### Logs

```bash
# Follow live
journalctl -u longeny-gateway -f
journalctl -u longeny-auth -f
journalctl -u longeny-user-provider -f

# Last N lines
journalctl -u longeny-gateway -n 100

# Since last boot
journalctl -u longeny-gateway -b

# Since specific time
journalctl -u longeny-gateway --since "2026-05-01 10:00:00"
```

---

## Docker Services (Postgres + Redis + ChromaDB)

```bash
# Status
docker ps

# Restart Postgres
docker restart longeny-postgres

# Restart Redis
docker restart longeny-redis

# Restart ChromaDB
docker restart longeny-chroma

# Postgres shell
docker exec -it longeny-postgres psql -U longeny -d longeny_core

# Redis CLI
docker exec -it longeny-redis redis-cli
```

### Postgres Databases

| Database | Purpose |
|----------|---------|
| `longeny_auth` | Credentials, roles, sessions, audit logs |
| `longeny_core` | Users, providers, onboarding |
| `longeny_bookings` | Bookings (Week 5) |

---

## Deploying Code Updates

### Update a Single Service File

```bash
# From local machine — copy updated file to EC2
scp -i pemKey/longeny.pem \
  apps/user-provider-service/src/services/onboarding.service.ts \
  ubuntu@13.126.33.146:/home/ubuntu/longeny/apps/user-provider-service/src/services/

# Then restart the service
ssh -i pemKey/longeny.pem ubuntu@13.126.33.146 \
  "sudo systemctl restart longeny-user-provider"
```

### Copy Full Service Directory

```bash
scp -i pemKey/longeny.pem -r \
  apps/user-provider-service/src/ \
  ubuntu@13.126.33.146:/home/ubuntu/longeny/apps/user-provider-service/
```

### Apply Schema Migration

Run after deploying schema changes. Drizzle push applies to existing databases in-place.

```bash
ssh -i pemKey/longeny.pem ubuntu@13.126.33.146
cd /home/ubuntu/longeny/apps/user-provider-service
set -a && source /home/ubuntu/longeny/.env && set +a
/home/ubuntu/.bun/bin/bunx drizzle-kit push
```

---

## Environment Variables

All service config lives in `/home/ubuntu/longeny/.env`.

```bash
# View (on EC2)
cat /home/ubuntu/longeny/.env

# Edit
sudo nano /home/ubuntu/longeny/.env

# After editing, restart affected services
sudo systemctl restart longeny-gateway
```

Key variables that differ from local development:

| Variable | EC2 Value |
|----------|-----------|
| `GATEWAY_PUBLIC_URL` | `http://13.126.33.146:4001` |
| `REDIS_HOST` | `localhost` |
| `REDIS_PORT` | `6379` |
| `AWS_REGION` | `ap-south-1` |
| `NODE_ENV` | `production` |

---

## Database Backups

### Manual Backup

```bash
# On EC2
sudo bash /opt/longeny/backups/pg-backup.sh
```

### Backup Schedule

Automated daily at 2:00 AM UTC via cron. Backups land at:

```
s3://longeny-uploads-836533914754/backups/postgres/YYYY-MM-DD/
```

### List Recent Backups

```bash
aws s3 ls s3://longeny-uploads-836533914754/backups/postgres/ \
  --profile longeny
```

### Restore from Backup

```bash
# Download
aws s3 cp \
  s3://longeny-uploads-836533914754/backups/postgres/2026-05-01/longeny_core.sql.gz \
  /tmp/longeny_core.sql.gz

# Decompress
gunzip /tmp/longeny_core.sql.gz

# Restore
docker exec -i longeny-postgres psql -U longeny longeny_core < /tmp/longeny_core.sql
```

---

## Troubleshooting

### Service Won't Start

```bash
# Check for errors in journal
journalctl -u longeny-gateway -n 50 --no-pager

# Check if port is already in use
ss -tlnp | grep 4001

# Kill process on port
fuser -k 4001/tcp
```

### Gateway Health Shows Service Unreachable

```bash
# Confirm individual service is up
curl http://localhost:4002/health  # auth
curl http://localhost:4003/health  # user-provider

# Check if service is bound to port
ss -tlnp | grep 4002
```

### Postgres Connection Refused

```bash
# Check container is running
docker ps | grep postgres

# Check port binding
docker port longeny-postgres

# Check logs
docker logs longeny-postgres --tail 50
```

### JWT Errors After Redeployment

If `JWT_ACCESS_SECRET` or `JWT_REFRESH_SECRET` changed in `.env`, existing tokens are invalidated. Users need to log in again. This is expected.

### Swagger UI Pointing to Localhost

Verify `GATEWAY_PUBLIC_URL` is set in `/home/ubuntu/longeny/.env`:

```bash
grep GATEWAY_PUBLIC_URL /home/ubuntu/longeny/.env
# Expected: GATEWAY_PUBLIC_URL=http://13.126.33.146:4001
```

Restart gateway after any `.env` change:

```bash
sudo systemctl restart longeny-gateway
```

---

## Useful Direct DB Queries

```bash
# Connect to auth DB
docker exec -it longeny-postgres psql -U longeny -d longeny_auth

# Connect to core DB
docker exec -it longeny-postgres psql -U longeny -d longeny_core
```

```sql
-- List users
SELECT id, email, status FROM credentials ORDER BY created_at DESC LIMIT 20;

-- Check user roles
SELECT c.email, r.name as role
FROM credentials c
JOIN user_roles ur ON ur.credential_id = c.id
JOIN roles r ON r.id = ur.role_id
ORDER BY c.email;

-- Check provider onboarding status
SELECT p.id, c.email, po.status, po.completed_sections
FROM provider_onboarding po
JOIN providers p ON p.id = po.provider_id
JOIN users u ON u.id = p.user_id
JOIN credentials c ON c.id = u.auth_id
ORDER BY po.created_at DESC;

-- Assign provider role to user
INSERT INTO user_roles (credential_id, role_id)
SELECT c.id, r.id FROM credentials c, roles r
WHERE c.email = 'user@example.com' AND r.name = 'provider'
ON CONFLICT DO NOTHING;

-- Activate account
UPDATE credentials
SET status = 'active', email_verified = true
WHERE email = 'user@example.com';
```
