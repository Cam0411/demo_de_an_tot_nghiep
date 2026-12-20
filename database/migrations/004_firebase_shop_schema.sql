-- 004: typed Firestore tables matching the shop's real collections (orders, items, products, transactions).

ALTER TABLE stg_firebase_orders
    ADD COLUMN payment_status   VARCHAR(30)    NULL AFTER status,
    ADD COLUMN subtotal         DECIMAL(18, 2) NULL AFTER total_amount,
    ADD COLUMN discount_amount  DECIMAL(18, 2) NULL AFTER subtotal,
    ADD COLUMN combo_discount   DECIMAL(18, 2) NULL AFTER discount_amount,
    ADD COLUMN gift_wrap_fee    DECIMAL(18, 2) NULL AFTER combo_discount,
    ADD COLUMN coupon_code      VARCHAR(100)   NULL AFTER gift_wrap_fee,
    ADD COLUMN shipping_carrier VARCHAR(100)   NULL AFTER payment_method;

ALTER TABLE fact_orders
    ADD COLUMN payment_status VARCHAR(30) NULL AFTER status;

CREATE TABLE IF NOT EXISTS stg_firebase_order_items (
    tenant_id          VARCHAR(100) NOT NULL,
    order_id           VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    line_no            INT          NOT NULL,
    product_id         VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
    product_name       VARCHAR(500) NULL,
    price              DECIMAL(18, 2) NULL,
    quantity           INT          NULL,
    image_url          VARCHAR(1000) NULL,
    last_seen_batch_id CHAR(36)     NOT NULL,
    loaded_at          DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY (tenant_id, order_id, line_no),
    KEY ix_order_items_product (product_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS stg_firebase_products (
    tenant_id          VARCHAR(100) NOT NULL,
    product_id         VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    name               VARCHAR(500) NULL,
    category           VARCHAR(255) NULL,
    price              DECIMAL(18, 2) NULL,
    stock              INT          NULL,
    material           VARCHAR(255) NULL,
    slug               VARCHAR(500) NULL,
    is_popular         TINYINT(1)   NULL,
    is_vip_only        TINYINT(1)   NULL,
    hide_price         TINYINT(1)   NULL,
    created_at         DATETIME(6)  NULL,
    is_deleted         TINYINT(1)   NOT NULL DEFAULT 0,
    last_seen_batch_id CHAR(36)     NOT NULL,
    loaded_at          DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY (tenant_id, product_id),
    KEY ix_products_category (category)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS stg_firebase_transactions (
    tenant_id          VARCHAR(100) NOT NULL,
    transaction_id     VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    order_id           VARCHAR(100) NULL COMMENT 'order code, e.g. DTV-661139',
    order_doc_id       VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
    amount             DECIMAL(18, 2) NULL,
    gateway            VARCHAR(50)  NULL,
    kind               VARCHAR(50)  NULL,
    status             VARCHAR(30)  NULL,
    created_at         DATETIME(6)  NULL,
    processed_at       DATETIME(6)  NULL,
    is_deleted         TINYINT(1)   NOT NULL DEFAULT 0,
    last_seen_batch_id CHAR(36)     NOT NULL,
    loaded_at          DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY (tenant_id, transaction_id),
    KEY ix_fb_txn_order (order_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
