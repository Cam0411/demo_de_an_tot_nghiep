DELETE FROM mart_payment_daily
 WHERE tenant_id = :tenant_id AND business_date BETWEEN :start_date AND :end_date;

INSERT INTO mart_payment_daily (tenant_id, business_date, account_number, transfer_type, match_status, tx_count, amount)
SELECT tenant_id, payment_date, COALESCE(account_number, ''), transfer_type, match_status, COUNT(*), SUM(amount)
  FROM fact_payments
 WHERE tenant_id = :tenant_id AND payment_date BETWEEN :start_date AND :end_date
 GROUP BY tenant_id, payment_date, COALESCE(account_number, ''), transfer_type, match_status;
