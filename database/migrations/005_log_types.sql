-- Bước 3–4 của quy trình: khai báo log_type trong "database admin".
-- One row per data stream (log_type) and shop: what it pulls, where it lands, how it is run.
-- Filled / refreshed by `python -m scripts.log_types --register` (idempotent, also run by scripts.migrate).
-- Operators may edit `enabled`, `schedule`, `owner`, `notes`; --register never overwrites them.
CREATE TABLE IF NOT EXISTS ops_log_types (
    tenant_id     VARCHAR(100) NOT NULL,
    shop_id       VARCHAR(100) NOT NULL,
    log_type      VARCHAR(100) NOT NULL COMMENT 'e.g. ga4_traffic, firebase_orders, sepay_transactions',
    shop_name     VARCHAR(200) NULL,
    source        VARCHAR(50)  NOT NULL COMMENT 'ops_pipeline_runs.source',
    entity        VARCHAR(150) NOT NULL COMMENT 'ops_pipeline_runs.entity',
    main_stream   VARCHAR(100) NOT NULL COMMENT 'connector that calls the API (luồng chính)',
    ingestion     VARCHAR(10)  NOT NULL COMMENT 'pull = we call the API, push = the source calls us (webhook)',
    raw_table     VARCHAR(100) NULL     COMMENT 'raw layer: original JSON + ingested_at',
    target_tables JSON         NOT NULL COMMENT 'staging tables (bảng con) this branch writes',
    grain         VARCHAR(300) NULL     COMMENT 'what one row of the main target table represents',
    incremental   VARCHAR(300) NULL     COMMENT 'how the next run knows where to start',
    schedule      VARCHAR(100) NULL,
    enabled       TINYINT(1)   NOT NULL DEFAULT 1,
    owner         VARCHAR(100) NULL,
    notes         TEXT         NULL,
    registered_at DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    updated_at    DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY (tenant_id, shop_id, log_type),
    KEY ix_log_types_run (source, entity)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
