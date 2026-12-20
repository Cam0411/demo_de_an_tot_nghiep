-- 009: change data capture (CDC) inside MySQL.
-- Triggers on the tables people care about write one row per business change into ops_change_events.
-- The backend reads new rows every few seconds (id > last seen), pushes them to open dashboards
-- (notification + refresh) and filters them by department: `domain` says who may see an event.
--
--   domain      tables
--   sales       stg_firebase_orders (new order; status / payment / amount / deleted changed)
--   inventory   stg_firebase_products (new product; stock / price / deleted changed)
--   finance     stg_sepay_transactions (money in / out), fact_payments (payment matched to an order),
--               stg_firebase_transactions (new transaction; status changed)
--   operations  ops_pipeline_runs (a run finished), ops_data_quality_results (a rule failed)
--
-- An UPDATE that changes none of the watched columns (the pipeline re-upserts the same values) writes
-- nothing. `summary` holds a few fields for the message, never personal data (no email, phone,
-- transfer content). Each trigger is ONE statement so the migration runner can split the file on ';'.
-- Creating triggers with binary logging on needs SUPER, or once as root:
--   SET GLOBAL log_bin_trust_function_creators = 1;
-- (see docs/huong_dan_chay.md). Old rows are deleted by the backend after CDC_RETENTION_DAYS (14).

CREATE TABLE IF NOT EXISTS ops_change_events (
    id          BIGINT       NOT NULL AUTO_INCREMENT PRIMARY KEY,
    occurred_at DATETIME(6)  NOT NULL,
    tenant_id   VARCHAR(100) NOT NULL,
    domain      VARCHAR(20)  NOT NULL,
    table_name  VARCHAR(64)  NOT NULL,
    op          VARCHAR(10)  NOT NULL,
    entity_key  VARCHAR(255) NULL,
    summary     JSON         NULL,
    KEY ix_change_time (occurred_at),
    KEY ix_change_domain (domain, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ---------------- sales: orders ----------------
DROP TRIGGER IF EXISTS trg_cdc_orders_ins;
CREATE TRIGGER trg_cdc_orders_ins AFTER INSERT ON stg_firebase_orders FOR EACH ROW
    INSERT INTO ops_change_events (occurred_at, tenant_id, domain, table_name, op, entity_key, summary)
    VALUES (UTC_TIMESTAMP(6), NEW.tenant_id, 'sales', 'stg_firebase_orders', 'insert', COALESCE(NEW.order_code, NEW.order_id),
            JSON_OBJECT('status', NEW.status, 'payment_status', NEW.payment_status, 'total_amount', NEW.total_amount,
                        'payment_method', NEW.payment_method, 'created_at', NEW.created_at));

DROP TRIGGER IF EXISTS trg_cdc_orders_upd;
CREATE TRIGGER trg_cdc_orders_upd AFTER UPDATE ON stg_firebase_orders FOR EACH ROW
    INSERT INTO ops_change_events (occurred_at, tenant_id, domain, table_name, op, entity_key, summary)
    SELECT UTC_TIMESTAMP(6), NEW.tenant_id, 'sales', 'stg_firebase_orders', IF(NEW.is_deleted = 1 AND OLD.is_deleted = 0, 'delete', 'update'),
           COALESCE(NEW.order_code, NEW.order_id),
           JSON_OBJECT('status', NEW.status, 'old_status', OLD.status,
                       'payment_status', NEW.payment_status, 'old_payment_status', OLD.payment_status,
                       'total_amount', NEW.total_amount, 'old_total_amount', OLD.total_amount)
      FROM DUAL
     WHERE NOT (OLD.status <=> NEW.status AND OLD.payment_status <=> NEW.payment_status
                AND OLD.total_amount <=> NEW.total_amount AND OLD.is_deleted <=> NEW.is_deleted);

-- ---------------- inventory: products ----------------
DROP TRIGGER IF EXISTS trg_cdc_products_ins;
CREATE TRIGGER trg_cdc_products_ins AFTER INSERT ON stg_firebase_products FOR EACH ROW
    INSERT INTO ops_change_events (occurred_at, tenant_id, domain, table_name, op, entity_key, summary)
    VALUES (UTC_TIMESTAMP(6), NEW.tenant_id, 'inventory', 'stg_firebase_products', 'insert', NEW.product_id,
            JSON_OBJECT('name', LEFT(NEW.name, 120), 'category', NEW.category, 'stock', NEW.stock, 'price', NEW.price));

DROP TRIGGER IF EXISTS trg_cdc_products_upd;
CREATE TRIGGER trg_cdc_products_upd AFTER UPDATE ON stg_firebase_products FOR EACH ROW
    INSERT INTO ops_change_events (occurred_at, tenant_id, domain, table_name, op, entity_key, summary)
    SELECT UTC_TIMESTAMP(6), NEW.tenant_id, 'inventory', 'stg_firebase_products', IF(NEW.is_deleted = 1 AND OLD.is_deleted = 0, 'delete', 'update'),
           NEW.product_id,
           JSON_OBJECT('name', LEFT(NEW.name, 120), 'category', NEW.category, 'stock', NEW.stock, 'old_stock', OLD.stock,
                       'price', NEW.price, 'old_price', OLD.price)
      FROM DUAL
     WHERE NOT (OLD.stock <=> NEW.stock AND OLD.price <=> NEW.price AND OLD.is_deleted <=> NEW.is_deleted);

-- ---------------- finance: bank transactions, matched payments, Firebase transactions ----------------
DROP TRIGGER IF EXISTS trg_cdc_sepay_ins;
CREATE TRIGGER trg_cdc_sepay_ins AFTER INSERT ON stg_sepay_transactions FOR EACH ROW
    INSERT INTO ops_change_events (occurred_at, tenant_id, domain, table_name, op, entity_key, summary)
    VALUES (UTC_TIMESTAMP(6), NEW.tenant_id, 'finance', 'stg_sepay_transactions', 'insert', NEW.payment_code,
            JSON_OBJECT('transfer_type', NEW.transfer_type, 'amount', NEW.amount, 'bank', NEW.bank_brand_name,
                        'payment_code', NEW.payment_code, 'transaction_at', NEW.transaction_at));

DROP TRIGGER IF EXISTS trg_cdc_payments_ins;
CREATE TRIGGER trg_cdc_payments_ins AFTER INSERT ON fact_payments FOR EACH ROW
    INSERT INTO ops_change_events (occurred_at, tenant_id, domain, table_name, op, entity_key, summary)
    SELECT UTC_TIMESTAMP(6), NEW.tenant_id, 'finance', 'fact_payments', 'insert', NEW.matched_order_id,
           JSON_OBJECT('match_status', NEW.match_status, 'amount', NEW.amount, 'payment_code', NEW.payment_code)
      FROM DUAL
     WHERE NEW.transfer_type = 'in';

DROP TRIGGER IF EXISTS trg_cdc_payments_upd;
CREATE TRIGGER trg_cdc_payments_upd AFTER UPDATE ON fact_payments FOR EACH ROW
    INSERT INTO ops_change_events (occurred_at, tenant_id, domain, table_name, op, entity_key, summary)
    SELECT UTC_TIMESTAMP(6), NEW.tenant_id, 'finance', 'fact_payments', 'update', NEW.matched_order_id,
           JSON_OBJECT('match_status', NEW.match_status, 'old_match_status', OLD.match_status, 'amount', NEW.amount,
                       'payment_code', NEW.payment_code)
      FROM DUAL
     WHERE NOT (OLD.match_status <=> NEW.match_status AND OLD.matched_order_id <=> NEW.matched_order_id);

DROP TRIGGER IF EXISTS trg_cdc_fbtx_ins;
CREATE TRIGGER trg_cdc_fbtx_ins AFTER INSERT ON stg_firebase_transactions FOR EACH ROW
    INSERT INTO ops_change_events (occurred_at, tenant_id, domain, table_name, op, entity_key, summary)
    VALUES (UTC_TIMESTAMP(6), NEW.tenant_id, 'finance', 'stg_firebase_transactions', 'insert', NEW.order_id,
            JSON_OBJECT('kind', NEW.kind, 'status', NEW.status, 'gateway', NEW.gateway, 'amount', NEW.amount));

DROP TRIGGER IF EXISTS trg_cdc_fbtx_upd;
CREATE TRIGGER trg_cdc_fbtx_upd AFTER UPDATE ON stg_firebase_transactions FOR EACH ROW
    INSERT INTO ops_change_events (occurred_at, tenant_id, domain, table_name, op, entity_key, summary)
    SELECT UTC_TIMESTAMP(6), NEW.tenant_id, 'finance', 'stg_firebase_transactions', 'update', NEW.order_id,
           JSON_OBJECT('kind', NEW.kind, 'status', NEW.status, 'old_status', OLD.status, 'gateway', NEW.gateway, 'amount', NEW.amount)
      FROM DUAL
     WHERE NOT (OLD.status <=> NEW.status AND OLD.amount <=> NEW.amount);

-- ---------------- operations: pipeline runs, quality ----------------
DROP TRIGGER IF EXISTS trg_cdc_runs_upd;
CREATE TRIGGER trg_cdc_runs_upd AFTER UPDATE ON ops_pipeline_runs FOR EACH ROW
    INSERT INTO ops_change_events (occurred_at, tenant_id, domain, table_name, op, entity_key, summary)
    SELECT UTC_TIMESTAMP(6), NEW.tenant_id, 'operations', 'ops_pipeline_runs', 'update', CONCAT(NEW.source, '/', NEW.entity),
           JSON_OBJECT('status', NEW.status, 'source', NEW.source, 'entity', NEW.entity, 'records_loaded', NEW.records_loaded,
                       'error', LEFT(NEW.error_message, 300), 'triggered_by', NEW.triggered_by)
      FROM DUAL
     WHERE OLD.status = 'running' AND NEW.status <> 'running';

DROP TRIGGER IF EXISTS trg_cdc_quality_ins;
CREATE TRIGGER trg_cdc_quality_ins AFTER INSERT ON ops_data_quality_results FOR EACH ROW
    INSERT INTO ops_change_events (occurred_at, tenant_id, domain, table_name, op, entity_key, summary)
    SELECT UTC_TIMESTAMP(6), '*', 'operations', 'ops_data_quality_results', 'insert', NEW.rule_name,
           JSON_OBJECT('rule', NEW.rule_name, 'source', NEW.source, 'severity', NEW.severity, 'observed', NEW.observed,
                       'threshold', NEW.threshold)
      FROM DUAL
     WHERE NEW.passed = 0;
