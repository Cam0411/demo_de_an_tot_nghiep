-- Payments: classify each bank transaction and match incoming transfers to orders by payment code.
-- Matching ignores case and '-' (banks often strip it: "DTV841801" in the transfer = order "DTV-841801").
-- Recent unmatched payments are re-evaluated: orders may arrive later.
INSERT INTO fact_payments (
    dedupe_key, tenant_id, transaction_at, payment_date, account_number, bank_brand_name, transfer_type,
    amount, payment_code, reference_number, matched_order_id, match_status, seen_via_webhook, seen_via_api, built_at)
SELECT * FROM (
    WITH p AS (
        SELECT st.*
          FROM stg_sepay_transactions st
         WHERE st.tenant_id = :tenant_id
           AND (DATE(CONVERT_TZ(st.transaction_at, '+00:00', :tz_offset)) BETWEEN :start_date AND :end_date
                OR st.updated_at >= :start_date
                OR EXISTS (SELECT 1 FROM fact_payments f
                            WHERE f.dedupe_key = st.dedupe_key
                              AND f.match_status IN ('order_not_found', 'amount_mismatch')
                              AND f.payment_date >= :start_date - INTERVAL 30 DAY))
    ), o AS (
        SELECT code_key, order_id, total_amount
          FROM (SELECT REPLACE(order_code, '-', '') AS code_key, order_id, total_amount,
                       ROW_NUMBER() OVER (PARTITION BY REPLACE(order_code, '-', '')
                                          ORDER BY updated_at DESC, created_at DESC) AS rn
                  FROM fact_orders
                 WHERE tenant_id = :tenant_id AND order_code IS NOT NULL AND is_deleted = 0) ranked
         WHERE rn = 1
    )
    SELECT p.dedupe_key, p.tenant_id, p.transaction_at,
           DATE(CONVERT_TZ(p.transaction_at, '+00:00', :tz_offset)) AS payment_date,
           p.account_number, p.bank_brand_name, p.transfer_type, p.amount, p.payment_code, p.reference_number,
           CASE WHEN p.transfer_type = 'in' THEN o.order_id END AS matched_order_id,
           CASE WHEN p.transfer_type = 'out' THEN 'outgoing'
                WHEN p.payment_code IS NULL THEN 'no_code'
                WHEN o.order_id IS NULL THEN 'order_not_found'
                WHEN o.total_amount IS NOT NULL AND o.total_amount <> p.amount THEN 'amount_mismatch'
                ELSE 'matched' END AS match_status,
           p.seen_via_webhook, p.seen_via_api, UTC_TIMESTAMP(6) AS built_at
      FROM p LEFT JOIN o ON o.code_key = REPLACE(p.payment_code, '-', '')
) AS s
ON DUPLICATE KEY UPDATE
    transaction_at = s.transaction_at, payment_date = s.payment_date, account_number = s.account_number,
    bank_brand_name = s.bank_brand_name, amount = s.amount, payment_code = s.payment_code,
    reference_number = s.reference_number, matched_order_id = s.matched_order_id, match_status = s.match_status,
    seen_via_webhook = s.seen_via_webhook, seen_via_api = s.seen_via_api, built_at = s.built_at;
