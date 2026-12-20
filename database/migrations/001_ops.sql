-- 001: operational metadata (MySQL 8.0.19+). All DATETIME columns hold UTC.
-- Layers are table prefixes inside one database (MYSQL_DATABASE):
--   raw_*  source payloads | stg_* typed + deduplicated | fact_* warehouse | mart_* dashboard | ops_* operations

CREATE TABLE IF NOT EXISTS ops_pipeline_runs (
    run_id            CHAR(36)     NOT NULL PRIMARY KEY,
    source            VARCHAR(50)  NOT NULL,
    entity            VARCHAR(150) NOT NULL,
    mode              VARCHAR(20)  NOT NULL,
    tenant_id         VARCHAR(100) NOT NULL,
    start_date        DATE NULL,
    end_date          DATE NULL,
    status            VARCHAR(10)  NOT NULL,
    records_extracted INT          NOT NULL DEFAULT 0,
    records_loaded    INT          NOT NULL DEFAULT 0,
    error_message     TEXT NULL,
    details           JSON NULL,
    triggered_by      VARCHAR(150) NOT NULL DEFAULT 'cli',
    started_at        DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    finished_at       DATETIME(6) NULL,
    CONSTRAINT ck_runs_status CHECK (status IN ('running', 'success', 'failed')),
    KEY ix_runs_source_started (source, entity, started_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS ops_checkpoints (
    source         VARCHAR(50)  NOT NULL,
    entity         VARCHAR(150) NOT NULL,
    tenant_id      VARCHAR(100) NOT NULL,
    checkpoint_key VARCHAR(50)  NOT NULL DEFAULT 'watermark',
    value          VARCHAR(100) NOT NULL,
    updated_at     DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY (source, entity, tenant_id, checkpoint_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS ops_data_quality_results (
    id           BIGINT       NOT NULL AUTO_INCREMENT PRIMARY KEY,
    check_run_id CHAR(36)     NOT NULL,
    rule_name    VARCHAR(100) NOT NULL,
    source       VARCHAR(50)  NOT NULL,
    severity     VARCHAR(10)  NOT NULL,
    passed       TINYINT(1)   NOT NULL,
    observed     DECIMAL(20, 6) NULL,
    threshold    DECIMAL(20, 6) NULL,
    details      JSON NULL,
    window_start DATE NULL,
    window_end   DATE NULL,
    checked_at   DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    CONSTRAINT ck_dq_severity CHECK (severity IN ('error', 'warn')),
    KEY ix_dq_checked (checked_at),
    KEY ix_dq_rule (rule_name, checked_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS ops_reconciliation_results (
    id            BIGINT       NOT NULL AUTO_INCREMENT PRIMARY KEY,
    recon_run_id  CHAR(36)     NOT NULL,
    check_name    VARCHAR(100) NOT NULL,
    tenant_id     VARCHAR(100) NOT NULL,
    business_date DATE NULL,
    expected      DECIMAL(20, 2) NULL,
    actual        DECIMAL(20, 2) NULL,
    difference    DECIMAL(20, 2) NULL,
    status        VARCHAR(10)  NOT NULL,
    details       JSON NULL,
    checked_at    DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    CONSTRAINT ck_recon_status CHECK (status IN ('ok', 'warn', 'mismatch')),
    KEY ix_recon_checked (checked_at),
    KEY ix_recon_check_date (tenant_id, check_name, business_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
