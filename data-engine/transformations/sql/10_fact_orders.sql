-- Orders: upsert every order created in the window or (re)loaded since its start.
INSERT INTO fact_orders (
    tenant_id, order_id, order_code, customer_id, status, payment_status, is_revenue, total_amount, currency,
    payment_method, order_date, created_at, updated_at, is_deleted, built_at)
SELECT * FROM (
    SELECT o.tenant_id, o.order_id, o.order_code, o.customer_id, o.status, o.payment_status,
           CASE WHEN o.is_deleted = 0 AND LOWER(COALESCE(o.status, '')) NOT IN :excluded_statuses THEN 1 ELSE 0 END AS is_revenue,
           o.total_amount, o.currency, o.payment_method,
           DATE(CONVERT_TZ(o.created_at, '+00:00', :tz_offset)) AS order_date,
           o.created_at, o.updated_at, o.is_deleted, UTC_TIMESTAMP(6) AS built_at
      FROM stg_firebase_orders o
     WHERE o.tenant_id = :tenant_id
       AND (DATE(CONVERT_TZ(o.created_at, '+00:00', :tz_offset)) BETWEEN :start_date AND :end_date
            OR o.loaded_at >= :start_date)
) AS s
ON DUPLICATE KEY UPDATE
    order_code = s.order_code, customer_id = s.customer_id, status = s.status,
    payment_status = s.payment_status, is_revenue = s.is_revenue,
    total_amount = s.total_amount, currency = s.currency, payment_method = s.payment_method,
    order_date = s.order_date, created_at = s.created_at, updated_at = s.updated_at,
    is_deleted = s.is_deleted, built_at = s.built_at;
