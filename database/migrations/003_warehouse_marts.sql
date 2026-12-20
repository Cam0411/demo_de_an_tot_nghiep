-- 003: conformed facts and dashboard marts.

CREATE TABLE IF NOT EXISTS fact_orders (
    tenant_id      VARCHAR(100) NOT NULL,
    order_id       VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    order_code     VARCHAR(100) NULL,
    customer_id    VARCHAR(255) NULL,
    status         VARCHAR(50)  NULL,
    is_revenue     TINYINT(1)   NOT NULL COMMENT '0 for excluded statuses (cancelled, refunded...) or deleted',
    total_amount   DECIMAL(18, 2) NULL,
    currency       VARCHAR(10)  NULL,
    payment_method VARCHAR(50)  NULL,
    order_date     DATE         NULL COMMENT 'business-timezone date of created_at',
    created_at     DATETIME(6)  NULL,
    updated_at     DATETIME(6)  NULL,
    is_deleted     TINYINT(1)   NOT NULL DEFAULT 0,
    built_at       DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY (tenant_id, order_id),
    KEY ix_fact_orders_date (tenant_id, order_date),
    KEY ix_fact_orders_code (tenant_id, order_code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS fact_payments (
    dedupe_key       CHAR(64)     CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
    tenant_id        VARCHAR(100) NOT NULL,
    transaction_at   DATETIME(6)  NOT NULL,
    payment_date     DATE         NOT NULL,
    account_number   VARCHAR(50)  NULL,
    bank_brand_name  VARCHAR(100) NULL,
    transfer_type    VARCHAR(3)   NOT NULL,
    amount           BIGINT       NOT NULL,
    payment_code     VARCHAR(100) NULL,
    reference_number VARCHAR(100) NULL,
    matched_order_id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
    match_status     VARCHAR(20)  NOT NULL,
    seen_via_webhook TINYINT(1)   NOT NULL,
    seen_via_api     TINYINT(1)   NOT NULL,
    built_at         DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    CONSTRAINT ck_fact_pay_status CHECK (match_status IN ('matched', 'amount_mismatch', 'no_code', 'order_not_found', 'outgoing')),
    KEY ix_fact_payments_date (tenant_id, payment_date),
    KEY ix_fact_payments_status (match_status, payment_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS fact_ga4_traffic_daily (
    tenant_id             VARCHAR(100) NOT NULL,
    source_property_id    VARCHAR(32)  NOT NULL,
    report_date           DATE         NOT NULL,
    dimension_key         CHAR(32)     NOT NULL,
    session_source        VARCHAR(255) NOT NULL,
    session_medium        VARCHAR(255) NOT NULL,
    session_campaign_name VARCHAR(500) NOT NULL,
    device_category       VARCHAR(50)  NOT NULL,
    country               VARCHAR(100) NOT NULL,
    sessions              BIGINT NOT NULL,
    total_users           BIGINT NOT NULL COMMENT 'not additive across rows',
    new_users             BIGINT NOT NULL,
    engaged_sessions      BIGINT NOT NULL,
    built_at              DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY (source_property_id, report_date, dimension_key),
    KEY ix_fact_ga4_tenant_date (tenant_id, report_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS mart_daily_business (
    tenant_id             VARCHAR(100) NOT NULL,
    business_date         DATE    NOT NULL,
    orders_count          INT     NOT NULL,
    revenue_orders_count  INT     NOT NULL,
    order_revenue         DECIMAL(18, 2) NOT NULL,
    payments_in_count     INT     NOT NULL,
    payments_in_amount    BIGINT  NOT NULL,
    matched_payments      INT     NOT NULL,
    unmatched_payments    INT     NOT NULL,
    sessions              BIGINT  NULL,
    engaged_sessions      BIGINT  NULL,
    ga4_purchases         BIGINT  NULL,
    ga4_purchase_revenue  DECIMAL(18, 2) NULL,
    order_conversion_rate DECIMAL(10, 6) NULL COMMENT 'revenue orders / sessions',
    built_at              DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY (tenant_id, business_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS mart_marketing_channel_daily (
    tenant_id        VARCHAR(100) NOT NULL,
    business_date    DATE         NOT NULL,
    session_source   VARCHAR(255) NOT NULL,
    session_medium   VARCHAR(255) NOT NULL,
    sessions         BIGINT NOT NULL,
    engaged_sessions BIGINT NOT NULL,
    new_users        BIGINT NOT NULL,
    add_to_carts     BIGINT NOT NULL,
    checkouts        BIGINT NOT NULL,
    purchases        BIGINT NOT NULL,
    purchase_revenue DECIMAL(18, 2) NOT NULL,
    built_at         DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY (tenant_id, business_date, session_source, session_medium)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS mart_payment_daily (
    tenant_id      VARCHAR(100) NOT NULL,
    business_date  DATE         NOT NULL,
    account_number VARCHAR(50)  NOT NULL,
    transfer_type  VARCHAR(3)   NOT NULL,
    match_status   VARCHAR(20)  NOT NULL,
    tx_count       INT          NOT NULL,
    amount         BIGINT       NOT NULL,
    built_at       DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY (tenant_id, business_date, account_number, transfer_type, match_status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
