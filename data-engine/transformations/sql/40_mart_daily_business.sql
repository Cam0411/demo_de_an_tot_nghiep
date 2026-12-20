-- One row per business day combining orders (Firebase), payments (SePay) and traffic (GA4).
DELETE FROM mart_daily_business
 WHERE tenant_id = :tenant_id AND business_date BETWEEN :start_date AND :end_date;

INSERT INTO mart_daily_business (
    tenant_id, business_date, orders_count, revenue_orders_count, order_revenue, payments_in_count,
    payments_in_amount, matched_payments, unmatched_payments, sessions, engaged_sessions, ga4_purchases,
    ga4_purchase_revenue, order_conversion_rate)
WITH RECURSIVE days (d) AS (
    SELECT CAST(:start_date AS DATE)
    UNION ALL
    SELECT d + INTERVAL 1 DAY FROM days WHERE d < CAST(:end_date AS DATE)
), o AS (
    SELECT order_date AS d, COUNT(*) AS orders_count,
           SUM(is_revenue) AS revenue_orders_count,
           COALESCE(SUM(CASE WHEN is_revenue = 1 THEN total_amount END), 0) AS order_revenue
      FROM fact_orders
     WHERE tenant_id = :tenant_id AND is_deleted = 0 AND order_date BETWEEN :start_date AND :end_date
     GROUP BY order_date
), p AS (
    SELECT payment_date AS d,
           SUM(transfer_type = 'in') AS payments_in_count,
           COALESCE(SUM(CASE WHEN transfer_type = 'in' THEN amount END), 0) AS payments_in_amount,
           SUM(match_status = 'matched') AS matched_payments,
           SUM(transfer_type = 'in' AND match_status <> 'matched') AS unmatched_payments
      FROM fact_payments
     WHERE tenant_id = :tenant_id AND payment_date BETWEEN :start_date AND :end_date
     GROUP BY payment_date
), g AS (
    SELECT report_date AS d, SUM(sessions) AS sessions, SUM(engaged_sessions) AS engaged_sessions
      FROM fact_ga4_traffic_daily
     WHERE tenant_id = :tenant_id AND report_date BETWEEN :start_date AND :end_date
     GROUP BY report_date
), e AS (
    SELECT report_date AS d,
           SUM(CASE WHEN event_name = 'purchase' THEN COALESCE(ecommerce_purchases, event_count) END) AS ga4_purchases,
           SUM(CASE WHEN event_name = 'purchase' THEN purchase_revenue END) AS ga4_purchase_revenue
      FROM stg_ga4_ecommerce
     WHERE tenant_id = :tenant_id AND report_date BETWEEN :start_date AND :end_date
     GROUP BY report_date
)
SELECT :tenant_id, days.d,
       COALESCE(o.orders_count, 0), COALESCE(o.revenue_orders_count, 0), COALESCE(o.order_revenue, 0),
       COALESCE(p.payments_in_count, 0), COALESCE(p.payments_in_amount, 0),
       COALESCE(p.matched_payments, 0), COALESCE(p.unmatched_payments, 0),
       g.sessions, g.engaged_sessions, e.ga4_purchases, e.ga4_purchase_revenue,
       CASE WHEN COALESCE(g.sessions, 0) > 0 THEN ROUND(COALESCE(o.revenue_orders_count, 0) / g.sessions, 6) END
  FROM days
  LEFT JOIN o ON o.d = days.d
  LEFT JOIN p ON p.d = days.d
  LEFT JOIN g ON g.d = days.d
  LEFT JOIN e ON e.d = days.d;
