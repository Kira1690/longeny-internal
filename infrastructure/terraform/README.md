# LONGENY — AWS Infrastructure (Terraform)

Production-ready VPC + ECS Fargate setup for the LONGENY platform. 6 microservices behind an Application Load Balancer, running in private subnets across 2 AZs.

## Architecture

```
Internet
   │
   ▼
┌─────────────────────────────────────────────────┐
│ ALB (public subnets, 2 AZs)                     │
│   └─ :80 → target groups (path routing)         │
└─────────────────────────────────────────────────┘
   │
   ▼
┌─────────────────────────────────────────────────┐
│ ECS Fargate tasks (private subnets, 2 AZs)      │
│   ├─ gateway                :4001               │
│   ├─ auth-service           :4002               │
│   ├─ user-provider-service  :4003               │
│   ├─ booking-service        :4004               │
│   ├─ payment-service        :4005               │
│   └─ ai-content-service     :4006               │
└─────────────────────────────────────────────────┘
   │                │
   ▼                ▼
  RDS             ElastiCache Redis
 (private)        (private)
```

## Components

| Resource | Count | Purpose |
|----------|-------|---------|
| VPC | 1 | `10.0.0.0/16` |
| Public subnets | 2 | ALB, NAT Gateway |
| Private subnets | 2 | ECS tasks, RDS, Redis |
| Internet Gateway | 1 | Public egress |
| NAT Gateway | 1 (dev) / 2 (prod) | Private subnet outbound |
| S3 VPC endpoint | 1 | Skip NAT for S3 traffic |
| Security groups | 4 | ALB, ECS, RDS, Redis |
| ECR repositories | 6 | Container images per service |
| ECS cluster | 1 | Fargate + Fargate Spot |
| Task definitions | 6 | One per service |
| ECS services | 6 | Auto-scaled (CPU-based) |
| ALB + target groups | 1 + 6 | Path-based routing |
| CloudWatch log groups | 6 | 7-day (dev) / 30-day (prod) retention |
| IAM roles | 2 | ECS execution + task role |

## Usage

```bash
cd infrastructure/terraform

# One-time
terraform init

# Preview changes
terraform plan

# Apply
terraform apply

# Destroy (cleanup)
terraform destroy
```

### Environment toggle

```bash
terraform apply -var="environment=prod"
```

Prod mode enables:
- ALB deletion protection
- Multi-AZ NAT gateways
- 30-day log retention
- Min 2 tasks per service (HA)

## Cost estimate (idle dev)

| Resource | ~Monthly |
|----------|----------|
| NAT Gateway (1×) | $32 |
| ALB | $16 |
| ECS Fargate (6× minimal tasks) | ~$40 |
| CloudWatch logs + metrics | $5 |
| ECR storage | $1 |
| **Total (dev, idle)** | **~$95** |

Prod (2 tasks/service, 2 NATs): ~$180–$250/month base.

## Pre-deployment

1. Set AWS creds (env vars or `~/.aws/credentials`)
2. Build + push Docker images to ECR:
   ```bash
   aws ecr get-login-password --region us-east-1 | \
     docker login --username AWS --password-stdin <account>.dkr.ecr.us-east-1.amazonaws.com

   docker build -t longeny-dev/auth-service -f apps/auth-service/Dockerfile .
   docker tag longeny-dev/auth-service:latest <account>.dkr.ecr.us-east-1.amazonaws.com/longeny-dev/auth-service:latest
   docker push <account>.dkr.ecr.us-east-1.amazonaws.com/longeny-dev/auth-service:latest
   ```
3. Trigger ECS service update:
   ```bash
   aws ecs update-service --cluster longeny-dev-cluster \
     --service longeny-dev-auth-service --force-new-deployment
   ```

## State backend (follow-up)

Currently uses local state. For team use, migrate to S3 backend:

```hcl
terraform {
  backend "s3" {
    bucket = "longeny-terraform-state"
    key    = "dev/terraform.tfstate"
    region = "us-east-1"
  }
}
```
