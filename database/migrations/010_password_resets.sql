-- 010: "Quên mật khẩu" (forgot password) for dashboard accounts (Node backend).
-- All DATETIME columns hold UTC.
--
-- One row per reset code. A code is made when someone presses "Quên mật khẩu" (requested_by_user = 1;
-- the code is printed in the backend console and the request shows on the "Phân quyền" page) or when an
-- admin presses "Tạo mã đặt lại" for an account (issued_by = that admin). Only an HMAC of the code is
-- kept. A code works once, for 30 minutes, at most 5 wrong tries; a newer code cancels older ones.

CREATE TABLE IF NOT EXISTS app_password_resets (
    id                BIGINT      NOT NULL AUTO_INCREMENT PRIMARY KEY,
    user_id           INT         NOT NULL,
    code_hash         CHAR(64)    CHARACTER SET ascii NOT NULL,
    requested_by_user TINYINT(1)  NOT NULL DEFAULT 0,
    issued_by         VARCHAR(64) NULL,
    requested_ip      VARCHAR(64) NULL,
    attempts          INT         NOT NULL DEFAULT 0,
    created_at        DATETIME(6) NOT NULL,
    expires_at        DATETIME(6) NOT NULL,
    used_at           DATETIME(6) NULL,
    KEY ix_resets_user (user_id, used_at, expires_at),
    CONSTRAINT fk_resets_user FOREIGN KEY (user_id) REFERENCES app_users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
