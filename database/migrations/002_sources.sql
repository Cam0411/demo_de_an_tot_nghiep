-- 002: raw + staging tables for GA4, Firebase/Firestore and SePay.
-- Identifier columns use utf8mb4_bin (case-sensitive, like the sources). Codes used for
-- matching (order_code, payment_code) keep the default case-insensitive collation.

-- ===================== GA4: raw rows exactly as returned (metric values kept as strings) =====================
CREATE TABLE IF NOT EXISTS raw_ga4_traffic (
    id                 BIGINT      NOT NULL AUTO_INCREMENT PRIMARY KEY,
    batch_id           CHAR(36)    NOT NULL,
    tenant_id          VARCHAR(100) NOT NULL,
    source_property_id VARCHAR(32) NOT NULL,
    report_date        DATE        NOT NULL,
    dimensions         JSON        NOT NULL,
    metrics            JSON        NOT NULL,
    source_metadata    JSON NULL,
    ingested_at        DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    KEY ix_raw_ga4_traffic_date (source_property_id, report_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS raw_ga4_events (
    id                 BIGINT      NOT NULL AUTO_INCREMENT PRIMARY KEY,
    batch_id           CHAR(36)    NOT NULL,
    tenant_id          VARCHAR(100) NOT NULL,
    source_property_id VARCHAR(32) NOT NULL,
    report_date        DATE        NOT NULL,
    dimensions         JSON        NOT NULL,
    metrics            JSON        NOT NULL,
    source_metadata    JSON NULL,
    ingested_at        DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    KEY ix_raw_ga4_events_date (source_property_id, report_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS raw_ga4_ecommerce (
    id                 BIGINT      NOT NULL AUTO_INCREMENT PRIMARY KEY,
    batch_id           CHAR(36)    NOT NULL,
    tenant_id          VARCHAR(100) NOT NULL,
    source_property_id VARCHAR(32) NOT NULL,
    report_date        DATE        NOT NULL,
    dimensions         JSON        NOT NULL,
    metrics            JSON        NOT NULL,
    source_metadata    JSON NULL,
    ingested_at        DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    KEY ix_raw_ga4_ecommerce_date (source_property_id, report_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ===================== GA4: staging (one row per dimension combination per day) =====================
CREATE TABLE IF NOT EXISTS stg_ga4_traffic (
    tenant_id             VARCHAR(100) NOT NULL,
    source_property_id    VARCHAR(32)  NOT NULL,
    report_date           DATE         NOT NULL,
    dimension_key         CHAR(32)     NOT NULL COMMENT 'md5 of the dimension values',
    session_source        VARCHAR(255) NULL,
    session_medium        VARCHAR(255) NULL,
    session_campaign_name VARCHAR(500) NULL,
    device_category       VARCHAR(50)  NULL,
    country               VARCHAR(100) NULL,
    sessions              BIGINT NULL,
    total_users           BIGINT NULL,
    new_users             BIGINT NULL,
    engaged_sessions      BIGINT NULL,
    engagement_rate       DECIMAL(10, 6) NULL,
    batch_id              CHAR(36)     NOT NULL,
    loaded_at             DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY (source_property_id, report_date, dimension_key),
    KEY ix_stg_ga4_traffic_tenant_date (tenant_id, report_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS stg_ga4_events (
    tenant_id          VARCHAR(100) NOT NULL,
    source_property_id VARCHAR(32)  NOT NULL,
    report_date        DATE         NOT NULL,
    dimension_key      CHAR(32)     NOT NULL,
    event_name         VARCHAR(100) NULL,
    device_category    VARCHAR(50)  NULL,
    session_source     VARCHAR(255) NULL,
    session_medium     VARCHAR(255) NULL,
    event_count        BIGINT NULL,
    total_users        BIGINT NULL,
    batch_id           CHAR(36)     NOT NULL,
    loaded_at          DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY (source_property_id, report_date, dimension_key),
    KEY ix_stg_ga4_events_tenant_date (tenant_id, report_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS stg_ga4_ecommerce (
    tenant_id           VARCHAR(100) NOT NULL,
    source_property_id  VARCHAR(32)  NOT NULL,
    report_date         DATE         NOT NULL,
    dimension_key       CHAR(32)     NOT NULL,
    event_name          VARCHAR(100) NULL,
    session_source      VARCHAR(255) NULL,
    session_medium      VARCHAR(255) NULL,
    event_count         BIGINT NULL,
    ecommerce_purchases BIGINT NULL COMMENT 'NULL when unavailable/incompatible in the property',
    purchase_revenue    DECIMAL(18, 2) NULL COMMENT 'GA4 property currency',
    batch_id            CHAR(36)     NOT NULL,
    loaded_at           DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY (source_property_id, report_date, dimension_key),
    KEY ix_stg_ga4_ecom_tenant_date (tenant_id, report_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ===================== Firebase / Firestore =====================
CREATE TABLE IF NOT EXISTS raw_firebase_documents (
    id            BIGINT       NOT NULL AUTO_INCREMENT PRIMARY KEY,
    batch_id      CHAR(36)     NOT NULL,
    tenant_id     VARCHAR(100) NOT NULL,
    project_id    VARCHAR(100) NOT NULL,
    collection    VARCHAR(150) NOT NULL,
    document_id   VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    document_path VARCHAR(1000) NOT NULL,
    data          JSON         NOT NULL COMMENT 'PII fields from firebase_entities.yaml are hashed',
    update_time   DATETIME(6)  NULL,
    ingested_at   DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    KEY ix_raw_firebase_doc (collection, document_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS stg_firebase_documents (
    tenant_id          VARCHAR(100) NOT NULL,
    collection         VARCHAR(150) NOT NULL,
    document_id        VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    data               JSON         NOT NULL,
    source_created_at  DATETIME(6)  NULL,
    source_updated_at  DATETIME(6)  NULL,
    is_deleted         TINYINT(1)   NOT NULL DEFAULT 0,
    last_seen_batch_id CHAR(36)     NOT NULL,
    loaded_at          DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY (tenant_id, collection, document_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS stg_firebase_orders (
    tenant_id          VARCHAR(100) NOT NULL,
    order_id           VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    order_code         VARCHAR(100) NULL,
    customer_id        VARCHAR(255) NULL,
    status             VARCHAR(50)  NULL,
    total_amount       DECIMAL(18, 2) NULL,
    currency           VARCHAR(10)  NULL,
    payment_method     VARCHAR(50)  NULL,
    created_at         DATETIME(6)  NULL,
    updated_at         DATETIME(6)  NULL,
    is_deleted         TINYINT(1)   NOT NULL DEFAULT 0,
    last_seen_batch_id CHAR(36)     NOT NULL,
    loaded_at          DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY (tenant_id, order_id),
    KEY ix_stg_orders_code (order_code),
    KEY ix_stg_orders_updated (updated_at),
    KEY ix_stg_orders_loaded (loaded_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ===================== SePay =====================
CREATE TABLE IF NOT EXISTS raw_sepay_webhook_events (
    id          BIGINT       NOT NULL AUTO_INCREMENT PRIMARY KEY,
    tenant_id   VARCHAR(100) NOT NULL,
    sepay_id    BIGINT       NOT NULL,
    payload     JSON         NOT NULL,
    received_at DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    remote_addr VARCHAR(64)  NULL,
    UNIQUE KEY uq_sepay_webhook_id (sepay_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS raw_sepay_api_transactions (
    id          BIGINT       NOT NULL AUTO_INCREMENT PRIMARY KEY,
    batch_id    CHAR(36)     NOT NULL,
    tenant_id   VARCHAR(100) NOT NULL,
    api_id      VARCHAR(64)  NOT NULL,
    payload     JSON         NOT NULL,
    ingested_at DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    KEY ix_raw_sepay_api_id (api_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- One row per bank transaction, merged from webhook and API.
-- dedupe_key = sha256(account_number|reference_number|transfer_type|amount), as recommended by SePay.
CREATE TABLE IF NOT EXISTS stg_sepay_transactions (
    dedupe_key       CHAR(64)     CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
    tenant_id        VARCHAR(100) NOT NULL,
    webhook_id       BIGINT       NULL,
    api_id           VARCHAR(64)  NULL,
    transaction_at   DATETIME(6)  NOT NULL COMMENT 'UTC',
    account_number   VARCHAR(50)  NULL,
    sub_account      VARCHAR(100) NULL,
    bank_brand_name  VARCHAR(100) NULL,
    transfer_type    VARCHAR(3)   NOT NULL,
    amount           BIGINT       NOT NULL COMMENT 'VND, integer',
    accumulated      BIGINT       NULL,
    content          TEXT         NULL,
    reference_number VARCHAR(100) NULL,
    payment_code     VARCHAR(100) NULL COMMENT 'SePay code or extracted with SEPAY_ORDER_CODE_PATTERN',
    seen_via_webhook TINYINT(1)   NOT NULL DEFAULT 0,
    seen_via_api     TINYINT(1)   NOT NULL DEFAULT 0,
    first_seen_at    DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    updated_at       DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    CONSTRAINT ck_sepay_type CHECK (transfer_type IN ('in', 'out')),
    CONSTRAINT ck_sepay_amount CHECK (amount >= 0),
    KEY ix_stg_sepay_at (tenant_id, transaction_at),
    KEY ix_stg_sepay_code (payment_code),
    KEY ix_stg_sepay_updated (updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
