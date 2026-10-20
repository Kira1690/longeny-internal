variable "aws_region" {
  description = "AWS region for all resources"
  type        = string
  default     = "us-east-1"
}

variable "environment" {
  description = "Deployment environment (dev, staging, prod)"
  type        = string
  default     = "dev"
}

variable "vpc_cidr" {
  description = "CIDR block for the VPC"
  type        = string
  default     = "10.0.0.0/16"
}

variable "public_subnet_cidrs" {
  description = "CIDR blocks for public subnets (2 AZs)"
  type        = list(string)
  default     = ["10.0.0.0/24", "10.0.1.0/24"]
}

variable "private_subnet_cidrs" {
  description = "CIDR blocks for private subnets (2 AZs)"
  type        = list(string)
  default     = ["10.0.10.0/24", "10.0.11.0/24"]
}

variable "enable_nat_gateway" {
  description = "Provision NAT gateway (costs ~$32/month) for private subnet egress"
  type        = bool
  default     = true
}

variable "single_nat_gateway" {
  description = "Use 1 NAT gateway across all AZs (dev/saves cost) vs 1 per AZ (prod HA)"
  type        = bool
  default     = true
}

variable "ecs_task_cpu" {
  description = "CPU units per Fargate task"
  type        = number
  default     = 512
}

variable "ecs_task_memory" {
  description = "Memory (MB) per Fargate task"
  type        = number
  default     = 1024
}
