# Database (MySQL 8.0.19+)

Migrations in `migrations/` are applied in filename order by `python -m scripts.migrate`
(from `data-engine/`) into `MYSQL_DATABASE` (default `data_flow`), tracked with checksums in
`ops_schema_migrations`. They only create new tables (`CREATE TABLE IF NOT EXISTS`); existing tables are untouched.

| File | Content |
|---|---|
| 001_ops.sql | `ops_pipeline_runs`, `ops_checkpoints`, `ops_data_quality_results`, `ops_reconciliation_results` |
| 002_sources.sql | `raw_*` and `stg_*` tables for GA4, Firestore, SePay |
| 003_warehouse_marts.sql | `fact_orders`, `fact_payments`, `fact_ga4_traffic_daily`, `mart_*` |

Conventions: utf8mb4, InnoDB, DATETIME(6) in **UTC**, source identifiers in `utf8mb4_bin` (case-sensitive),
order/payment codes in the default case-insensitive collation (used for matching).
Never edit an applied migration: add `004_<change>.sql`. Data dictionary: `docs/source_mapping.md`.
