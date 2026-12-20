-- 006: typed table for the Firestore `customers` collection.
-- email / phone / full_name are HMAC-hashed by the connector before storage; customer_id is the hashed
-- email, the SAME key as stg_firebase_orders.customer_id (hashed customerEmail), so registered customers
-- can be joined to their orders (customers who never ordered, first-order cohorts, ...).

CREATE TABLE IF NOT EXISTS stg_firebase_customers (
    tenant_id          VARCHAR(100) NOT NULL,
    document_id        VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    customer_id        VARCHAR(100) NULL COMMENT 'hashed email (h:...), joins stg_firebase_orders.customer_id',
    phone_hash         VARCHAR(100) NULL COMMENT 'hashed phone (h:...)',
    created_at         DATETIME(6)  NULL,
    is_deleted         TINYINT(1)   NOT NULL DEFAULT 0,
    last_seen_batch_id CHAR(36)     NOT NULL,
    loaded_at          DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY (tenant_id, document_id),
    KEY ix_fb_customers_customer (customer_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
