# ── ElastiCache Redis (M4 — production Redis for KB job status + sessions) ──

resource "aws_elasticache_subnet_group" "redis" {
  name       = "${local.name_prefix}-redis-subnet"
  subnet_ids = aws_subnet.private[*].id

  tags = { Name = "${local.name_prefix}-redis-subnet-group" }
}

resource "aws_elasticache_parameter_group" "redis" {
  family = "redis7"
  name   = "${local.name_prefix}-redis-params"

  parameter {
    name  = "maxmemory-policy"
    value = "allkeys-lru"
  }
}

resource "aws_elasticache_replication_group" "redis" {
  replication_group_id = "${local.name_prefix}-redis"
  description          = "Longeny Redis — KB job status tracking and session state"

  node_type            = "cache.t3.micro"
  num_cache_clusters   = 1
  port                 = 6379
  parameter_group_name = aws_elasticache_parameter_group.redis.name
  subnet_group_name    = aws_elasticache_subnet_group.redis.name
  security_group_ids   = [aws_security_group.redis.id]

  engine_version         = "7.1"
  at_rest_encryption_enabled = true
  transit_encryption_enabled = true

  # 24h snapshot window — aligns with KB job TTL
  snapshot_retention_limit = 1
  snapshot_window          = "03:00-04:00"

  auto_minor_version_upgrade = true
  apply_immediately          = true

  tags = { Name = "${local.name_prefix}-redis" }
}
