-- Marketing funnel by source / medium (GA4 only; GA4 revenue is in the property currency).
DELETE FROM mart_marketing_channel_daily
 WHERE tenant_id = :tenant_id AND business_date BETWEEN :start_date AND :end_date;

INSERT INTO mart_marketing_channel_daily (
    tenant_id, business_date, session_source, session_medium, sessions, engaged_sessions, new_users,
    add_to_carts, checkouts, purchases, purchase_revenue)
WITH t AS (
    SELECT report_date AS d, session_source AS src, session_medium AS med,
           SUM(sessions) AS sessions, SUM(engaged_sessions) AS engaged_sessions, SUM(new_users) AS new_users
      FROM fact_ga4_traffic_daily
     WHERE tenant_id = :tenant_id AND report_date BETWEEN :start_date AND :end_date
     GROUP BY report_date, session_source, session_medium
), e AS (
    SELECT report_date AS d, COALESCE(session_source, '') AS src, COALESCE(session_medium, '') AS med,
           SUM(CASE WHEN event_name = 'add_to_cart' THEN event_count ELSE 0 END) AS add_to_carts,
           SUM(CASE WHEN event_name = 'begin_checkout' THEN event_count ELSE 0 END) AS checkouts,
           SUM(CASE WHEN event_name = 'purchase' THEN COALESCE(ecommerce_purchases, event_count) ELSE 0 END) AS purchases,
           SUM(CASE WHEN event_name = 'purchase' THEN COALESCE(purchase_revenue, 0) ELSE 0 END) AS purchase_revenue
      FROM stg_ga4_ecommerce
     WHERE tenant_id = :tenant_id AND report_date BETWEEN :start_date AND :end_date
     GROUP BY report_date, COALESCE(session_source, ''), COALESCE(session_medium, '')
), k AS (  -- MySQL has no FULL OUTER JOIN: union the keys of both sides
    SELECT d, src, med FROM t UNION SELECT d, src, med FROM e
)
SELECT :tenant_id, k.d, k.src, k.med,
       COALESCE(t.sessions, 0), COALESCE(t.engaged_sessions, 0), COALESCE(t.new_users, 0),
       COALESCE(e.add_to_carts, 0), COALESCE(e.checkouts, 0), COALESCE(e.purchases, 0), COALESCE(e.purchase_revenue, 0)
  FROM k
  LEFT JOIN t ON t.d = k.d AND t.src = k.src AND t.med = k.med
  LEFT JOIN e ON e.d = k.d AND e.src = k.src AND e.med = k.med;
