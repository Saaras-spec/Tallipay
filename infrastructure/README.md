# Infrastructure Configs

Place service-specific configuration files here as each phase adds them:
- `docker/` — Dockerfiles for `@tallipay/api`, `@tallipay/workers`, `@tallipay/web`, and `apps/fraud-ml`
- `kafka/` — Topic definitions and local setup scripts (Phase 9)
- `prometheus/` — Scrape configs and alert rules (Phase 16)
- `grafana/` — Provisioned dashboards and datasources (Phase 16)
