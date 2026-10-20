# LONGENY — AWS Deployment

Production-style deployment of the LONGENY backend on AWS. Two deployment options are supported:

1. **EC2 + Docker (current/dev)** — simpler, single-host, ~$30/month
2. **ECS Fargate + ALB (planned/prod)** — multi-AZ, auto-scaling, ~$95/month (Terraform in `infrastructure/terraform/`)

---

## 🟢 Current Deployment (EC2)

**Environment:** `dev`
**Region:** `ap-south-1` (Mumbai)

| Resource | Value |
|----------|-------|
| EC2 instance | `i-0c09d15909422f8e2` |
| Instance type | `t3.medium` (2 vCPU, 4 GB RAM) |
| AMI | Ubuntu 24.04 |
| Public IP | `13.126.33.146` |
| Private IP | `172.31.34.232` |
| VPC | `vpc-076a849536e2f0715` (default, 172.31.0.0/16) |
| Key pair | `project-dev-key` |
| Security group | `sg-05d1caba308f2280f` |

### Open ports

| Port | Purpose | Source |
|------|---------|--------|
| 22 | SSH | 0.0.0.0/0 |
| 80 | HTTP (future ALB/Caddy) | 0.0.0.0/0 |
| 4001 | Gateway | 0.0.0.0/0 |
| 4002 | Auth service | 0.0.0.0/0 |
| 4003 | User-Provider service | 0.0.0.0/0 |

### Running services

| Service | Port | Process | URL |
|---------|------|---------|-----|
| Postgres 16 + pgvector | 5432 | Docker (`longeny-postgres`) | internal |
| Redis 7 | 6379 | Docker (`longeny-redis`) | internal |
| Auth service | 4002 | systemd (`longeny-auth`) | http://13.126.33.146:4002 |
| User-Provider service | 4003 | systemd (`longeny-user-provider`) | http://13.126.33.146:4003 |

Service units auto-restart on crash (`Restart=always, RestartSec=5`).

---

## SSH Access

```bash
ssh -i /path/to/project-dev-key.pem ubuntu@13.126.33.146
```

---

## Deployment Flow (current)

```bash
# 1. Sync code from local
rsync -az --exclude=node_modules --exclude=.git \
  -e "ssh -i project-dev-key.pem" \
  ./ ubuntu@13.126.33.146:/home/ubuntu/longeny/

# 2. Install deps, push schema, seed (first time only)
ssh -i project-dev-key.pem ubuntu@13.126.33.146 << 'EOF'
cd /home/ubuntu/longeny
set -a; source .env; set +a
bun install
cd apps/auth-service && bunx drizzle-kit push && bun run src/db/seed.ts
cd ../user-provider-service && bunx drizzle-kit push && bun run src/db/seed.ts
EOF

# 3. Restart services
ssh -i project-dev-key.pem ubuntu@13.126.33.146 \
  'sudo systemctl restart longeny-auth longeny-user-provider'

# 4. Verify
curl http://13.126.33.146:4002/health
curl http://13.126.33.146:4003/health
```

---

## Service Management

```bash
# On EC2
sudo systemctl status longeny-auth
sudo systemctl restart longeny-user-provider
sudo journalctl -u longeny-auth -f   # tail logs

# Docker infra
sudo docker ps
sudo docker logs longeny-postgres -f
```

---

## 🟡 Future Deployment (ECS Fargate)

Full production IaC in `infrastructure/terraform/`:
- Custom VPC (2 AZs, public + private subnets)
- NAT gateway, S3 VPC endpoint
- ECS cluster + Fargate tasks (6 services)
- ALB with path-based routing
- CloudWatch logs, ECR repos
- CPU-based auto-scaling

```bash
cd infrastructure/terraform
terraform init
terraform plan
terraform apply
```

See `infrastructure/terraform/README.md` for full details + cost estimates.

---

## Security Notes

- All DB access restricted to localhost (Docker network)
- PII encrypted at rest (AES-256-GCM)
- JWT secrets in `.env` (never committed)
- Security group currently allows `0.0.0.0/0` on service ports — **tighten before prod**
- No HTTPS yet — add Caddy/Nginx reverse proxy + Let's Encrypt for production
