-- 008: dashboard accounts, department access rules and the audit log (used by the Node backend).
-- All DATETIME columns hold UTC.
--
-- app_users            one account per person; department decides what data the account sees
--                      (admin | sale | inventory | marketing | accounting). Passwords are scrypt hashes.
-- app_department_rules which data domain (sales | inventory | marketing | finance | operations) each
--                      department may see. Edited on the "Phân quyền" page; admin always sees everything.
-- app_settings         small key/value settings kept by the backend (e.g. the session signing secret).
-- ops_audit_log        who did what: logins, denied access, jobs, schedule / user / rule changes.

CREATE TABLE IF NOT EXISTS app_users (
    id             INT          NOT NULL AUTO_INCREMENT PRIMARY KEY,
    username       VARCHAR(64)  CHARACTER SET ascii COLLATE ascii_general_ci NOT NULL,
    display_name   VARCHAR(150) NULL,
    department     VARCHAR(20)  NOT NULL,
    password_hash  VARCHAR(255) NOT NULL,
    is_active      TINYINT(1)   NOT NULL DEFAULT 1,
    token_version  INT          NOT NULL DEFAULT 1 COMMENT 'bumped on password change / disable: old sessions stop working',
    created_at     DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    updated_at     DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    last_login_at  DATETIME(6)  NULL,
    UNIQUE KEY uq_app_users_username (username),
    CONSTRAINT ck_app_users_department CHECK (department IN ('admin', 'sale', 'inventory', 'marketing', 'accounting'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS app_department_rules (
    department  VARCHAR(20)  NOT NULL,
    domain      VARCHAR(20)  NOT NULL,
    allowed     TINYINT(1)   NOT NULL DEFAULT 0,
    updated_by  VARCHAR(64)  NULL,
    updated_at  DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY (department, domain)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- default rules: each department sees its own domain only (INSERT IGNORE keeps later edits)
INSERT IGNORE INTO app_department_rules (department, domain, allowed) VALUES
    ('sale', 'sales', 1), ('sale', 'inventory', 0), ('sale', 'marketing', 0), ('sale', 'finance', 0), ('sale', 'operations', 0),
    ('inventory', 'sales', 0), ('inventory', 'inventory', 1), ('inventory', 'marketing', 0), ('inventory', 'finance', 0), ('inventory', 'operations', 0),
    ('marketing', 'sales', 0), ('marketing', 'inventory', 0), ('marketing', 'marketing', 1), ('marketing', 'finance', 0), ('marketing', 'operations', 0),
    ('accounting', 'sales', 0), ('accounting', 'inventory', 0), ('accounting', 'marketing', 0), ('accounting', 'finance', 1), ('accounting', 'operations', 0);

CREATE TABLE IF NOT EXISTS app_settings (
    setting_key   VARCHAR(64)  NOT NULL PRIMARY KEY,
    setting_value TEXT         NOT NULL,
    updated_at    DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS ops_audit_log (
    id          BIGINT       NOT NULL AUTO_INCREMENT PRIMARY KEY,
    occurred_at DATETIME(6)  NOT NULL,
    username    VARCHAR(64)  NULL,
    department  VARCHAR(20)  NULL,
    action      VARCHAR(64)  NOT NULL,
    target      VARCHAR(255) NULL,
    success     TINYINT(1)   NOT NULL DEFAULT 1,
    ip          VARCHAR(64)  NULL,
    detail      JSON         NULL,
    KEY ix_audit_time (occurred_at),
    KEY ix_audit_user (username, occurred_at),
    KEY ix_audit_action (action, occurred_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
