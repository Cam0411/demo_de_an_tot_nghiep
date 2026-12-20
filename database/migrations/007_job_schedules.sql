-- 007: schedules for the admin page's "Lịch chạy tự động" (run by the backend's in-process scheduler).
-- Times are stored in UTC; the admin page shows and edits them in Vietnam time (UTC+7).

CREATE TABLE IF NOT EXISTS ops_job_schedules (
    id                 INT          NOT NULL AUTO_INCREMENT,
    name               VARCHAR(80)  NOT NULL,
    job_type           VARCHAR(30)  NOT NULL COMMENT 'one of the whitelisted admin jobs (firebase, sepay, ga4, warehouse, bigquery, pipeline)',
    kind               VARCHAR(10)  NOT NULL COMMENT 'daily = at time_of_day; interval = every interval_minutes',
    time_of_day        CHAR(5)      NULL COMMENT 'HH:MM, Vietnam time (daily)',
    interval_minutes   INT          NULL COMMENT 'interval: 5..1440, aligned to Vietnam midnight',
    weekdays           VARCHAR(20)  NULL COMMENT 'ISO days 1=Mon..7=Sun, comma separated; NULL = every day',
    days_back          INT          NULL COMMENT 'NULL = the job default; N = the last N days up to today',
    push_bigquery      TINYINT(1)   NOT NULL DEFAULT 1,
    enabled            TINYINT(1)   NOT NULL DEFAULT 1,
    next_run_at        DATETIME(6)  NULL,
    last_run_at        DATETIME(6)  NULL,
    last_finished_at   DATETIME(6)  NULL,
    last_status        VARCHAR(20)  NULL COMMENT 'running / success / failed / skipped',
    last_job_id        CHAR(36)     NULL,
    last_message       VARCHAR(500) NULL,
    created_at         DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    updated_at         DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
    PRIMARY KEY (id),
    KEY ix_job_schedules_due (enabled, next_run_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
