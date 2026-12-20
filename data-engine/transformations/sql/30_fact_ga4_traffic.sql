-- GA4 traffic: rebuild the window from staging (GA4 numbers for recent days change).
DELETE FROM fact_ga4_traffic_daily
 WHERE tenant_id = :tenant_id AND report_date BETWEEN :start_date AND :end_date;

INSERT INTO fact_ga4_traffic_daily (
    tenant_id, source_property_id, report_date, dimension_key, session_source, session_medium,
    session_campaign_name, device_category, country, sessions, total_users, new_users, engaged_sessions)
SELECT tenant_id, source_property_id, report_date, dimension_key,
       COALESCE(session_source, ''), COALESCE(session_medium, ''), COALESCE(session_campaign_name, ''),
       COALESCE(device_category, ''), COALESCE(country, ''),
       COALESCE(sessions, 0), COALESCE(total_users, 0), COALESCE(new_users, 0), COALESCE(engaged_sessions, 0)
  FROM stg_ga4_traffic
 WHERE tenant_id = :tenant_id AND report_date BETWEEN :start_date AND :end_date;
