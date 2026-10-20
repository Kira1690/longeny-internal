terraform {
  required_version = ">= 1.5"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.60"
    }
  }
}

provider "aws" {
  region = var.aws_region

  default_tags {
    tags = {
      Project     = "longeny"
      Environment = var.environment
      ManagedBy   = "terraform"
      Owner       = "platform-team"
    }
  }
}

data "aws_caller_identity" "current" {}
data "aws_availability_zones" "available" {
  state = "available"
}

locals {
  name_prefix = "longeny-${var.environment}"
  azs         = slice(data.aws_availability_zones.available.names, 0, 2)
  services    = ["gateway", "auth-service", "user-provider-service", "booking-service", "payment-service", "ai-content-service"]
  service_ports = {
    gateway               = 4001
    auth-service          = 4002
    user-provider-service = 4003
    booking-service       = 4004
    payment-service       = 4005
    ai-content-service    = 4006
  }
}
