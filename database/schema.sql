-- ============================================================================
-- KeyVault Card-Key Trading Platform — MySQL 8.0 Schema (InnoDB / utf8mb4)
-- Guarantees:
--   1. Monetary amounts stored in integer cents (BIGINT UNSIGNED)
--   2. Card keys stored encrypted (AES-256-GCM) with SHA-256 dedup unique index
--   3. order_items.card_key_id UNIQUE index physically prevents double-delivery
--   4. Supports MySQL 8.0 SELECT ... FOR UPDATE SKIP LOCKED zero-oversell locking
--   5. Persistent Alipay async-notify idempotency (alipay_notify_events) & refund ledger (order_refunds)
-- ============================================================================

CREATE DATABASE IF NOT EXISTS `keyvault_db`
  DEFAULT CHARACTER SET utf8mb4
  DEFAULT COLLATE utf8mb4_0900_ai_ci;

USE `keyvault_db`;

-- 1. Users (Buyers & Administrators)
CREATE TABLE IF NOT EXISTS `users` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `username` VARCHAR(64) NOT NULL,
  `email` VARCHAR(160) NULL,
  `password_hash` VARCHAR(255) NOT NULL,
  `role` ENUM('user', 'admin') NOT NULL DEFAULT 'user',
  `status` ENUM('active', 'disabled') NOT NULL DEFAULT 'active',
  `failed_login_attempts` INT UNSIGNED NOT NULL DEFAULT 0,
  `locked_until` DATETIME NULL,
  `last_login_at` DATETIME NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_users_username` (`username`),
  UNIQUE KEY `uk_users_email` (`email`),
  KEY `idx_users_role_status` (`role`, `status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- 2. Products (Card-Key & Finished Account SKUs)
CREATE TABLE IF NOT EXISTS `products` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `sku_code` VARCHAR(64) NOT NULL,
  `name` VARCHAR(160) NOT NULL,
  `category` VARCHAR(64) NOT NULL DEFAULT '通用凭证',
  `description` VARCHAR(500) NOT NULL DEFAULT '',
  `delivery_note` VARCHAR(300) NOT NULL DEFAULT '支付宝付款成功后系统实时自动发放卡密，请及时保存。',
  `price_cents` INT UNSIGNED NOT NULL,
  `currency` VARCHAR(8) NOT NULL DEFAULT 'CNY',
  `stock_count` INT UNSIGNED NOT NULL DEFAULT 0,
  `sold_count` INT UNSIGNED NOT NULL DEFAULT 0,
  `max_per_order` INT UNSIGNED NOT NULL DEFAULT 10,
  `status` ENUM('active', 'inactive') NOT NULL DEFAULT 'active',
  `product_type` ENUM('card_key', 'account') NOT NULL DEFAULT 'card_key',
  `tier_pricing_json` TEXT NULL,
  `version` INT UNSIGNED NOT NULL DEFAULT 0,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_products_sku_code` (`sku_code`),
  KEY `idx_products_status_category` (`status`, `category`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- 3. Orders
CREATE TABLE IF NOT EXISTS `orders` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `order_no` VARCHAR(40) NOT NULL,
  `idempotency_key` VARCHAR(80) NOT NULL,
  `user_id` BIGINT UNSIGNED NULL,
  `buyer_username_snapshot` VARCHAR(64) NULL,
  `contact_email` VARCHAR(160) NOT NULL,
  `query_secret_hash` VARCHAR(255) NOT NULL,
  `product_id` BIGINT UNSIGNED NOT NULL,
  `sku_code_snapshot` VARCHAR(64) NOT NULL,
  `product_name_snapshot` VARCHAR(160) NOT NULL,
  `product_type` ENUM('card_key', 'account') NOT NULL DEFAULT 'card_key',
  `unit_price_cents` INT UNSIGNED NOT NULL,
  `quantity` INT UNSIGNED NOT NULL,
  `original_amount_cents` BIGINT UNSIGNED NULL,
  `discount_cents` BIGINT UNSIGNED NOT NULL DEFAULT 0,
  `coupon_code` VARCHAR(40) NULL,
  `total_amount_cents` BIGINT UNSIGNED NOT NULL,
  `refunded_amount_cents` BIGINT UNSIGNED NOT NULL DEFAULT 0,
  `status` ENUM('pending_payment', 'paid', 'delivered', 'expired', 'cancelled', 'refunded') NOT NULL DEFAULT 'pending_payment',
  `payment_channel` VARCHAR(32) NOT NULL DEFAULT 'alipay',
  `payment_trade_no` VARCHAR(80) NULL,
  `client_ip` VARCHAR(64) NULL,
  `expires_at` DATETIME NOT NULL,
  `paid_at` DATETIME NULL,
  `delivered_at` DATETIME NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_orders_order_no` (`order_no`),
  UNIQUE KEY `uk_orders_idempotency_key` (`idempotency_key`),
  UNIQUE KEY `uk_orders_payment_trade_no` (`payment_trade_no`),
  KEY `idx_orders_user_id` (`user_id`, `created_at`),
  KEY `idx_orders_product_id` (`product_id`),
  KEY `idx_orders_status_expires` (`status`, `expires_at`),
  KEY `idx_orders_contact_email` (`contact_email`),
  CONSTRAINT `fk_orders_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE SET NULL,
  CONSTRAINT `fk_orders_product` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- 4. Card Keys Inventory Pool
CREATE TABLE IF NOT EXISTS `card_keys` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `product_id` BIGINT UNSIGNED NOT NULL,
  `batch_no` VARCHAR(48) NOT NULL DEFAULT 'MANUAL',
  `key_code_encrypted` TEXT NOT NULL,
  `key_hash` CHAR(64) NOT NULL,
  `key_mask` VARCHAR(64) NOT NULL,
  `remark` VARCHAR(200) NOT NULL DEFAULT '',
  `status` ENUM('available', 'locked', 'sold', 'void') NOT NULL DEFAULT 'available',
  `order_id` BIGINT UNSIGNED NULL,
  `locked_until` DATETIME NULL,
  `sold_at` DATETIME NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_card_keys_key_hash` (`key_hash`),
  KEY `idx_card_keys_alloc` (`product_id`, `status`, `id`),
  KEY `idx_card_keys_order_id` (`order_id`),
  KEY `idx_card_keys_batch_no` (`batch_no`),
  CONSTRAINT `fk_card_keys_product` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`) ON DELETE RESTRICT,
  CONSTRAINT `fk_card_keys_order` FOREIGN KEY (`order_id`) REFERENCES `orders` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- 5. Order-to-CardKey Delivery Ledger (1-to-N, physical anti-double-spend constraint)
CREATE TABLE IF NOT EXISTS `order_items` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `order_id` BIGINT UNSIGNED NOT NULL,
  `card_key_id` BIGINT UNSIGNED NOT NULL,
  `delivered_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_order_items_card_key_id` (`card_key_id`),
  KEY `idx_order_items_order_id` (`order_id`),
  CONSTRAINT `fk_order_items_order` FOREIGN KEY (`order_id`) REFERENCES `orders` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_order_items_card_key` FOREIGN KEY (`card_key_id`) REFERENCES `card_keys` (`id`) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- 6. Excel Batch Import Logs
CREATE TABLE IF NOT EXISTS `import_batches` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `batch_no` VARCHAR(48) NOT NULL,
  `admin_user_id` BIGINT UNSIGNED NULL,
  `admin_username` VARCHAR(64) NOT NULL,
  `filename` VARCHAR(255) NOT NULL,
  `mode` ENUM('single_sku', 'multi_sku_upsert') NOT NULL DEFAULT 'multi_sku_upsert',
  `target_product_id` BIGINT UNSIGNED NULL,
  `total_rows` INT UNSIGNED NOT NULL DEFAULT 0,
  `inserted_rows` INT UNSIGNED NOT NULL DEFAULT 0,
  `duplicate_rows` INT UNSIGNED NOT NULL DEFAULT 0,
  `invalid_rows` INT UNSIGNED NOT NULL DEFAULT 0,
  `error_summary_json` JSON NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_import_batches_batch_no` (`batch_no`),
  KEY `idx_import_batches_created_at` (`created_at`),
  CONSTRAINT `fk_import_batches_admin` FOREIGN KEY (`admin_user_id`) REFERENCES `users` (`id`) ON DELETE SET NULL,
  CONSTRAINT `fk_import_batches_product` FOREIGN KEY (`target_product_id`) REFERENCES `products` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- 7. Security & Operational Audit Logs
CREATE TABLE IF NOT EXISTS `audit_logs` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `actor_id` BIGINT UNSIGNED NULL,
  `actor_username` VARCHAR(64) NOT NULL DEFAULT 'system',
  `actor_role` VARCHAR(16) NOT NULL DEFAULT 'system',
  `action` VARCHAR(64) NOT NULL,
  `target_type` VARCHAR(32) NOT NULL DEFAULT '',
  `target_id` VARCHAR(64) NOT NULL DEFAULT '',
  `detail_json` JSON NULL,
  `ip_address` VARCHAR(64) NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_audit_logs_action_time` (`action`, `created_at`),
  KEY `idx_audit_logs_actor` (`actor_username`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- 8. Alipay Async Notification Idempotency Ledger
CREATE TABLE IF NOT EXISTS `alipay_notify_events` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `notify_id` VARCHAR(128) NOT NULL,
  `notify_type` VARCHAR(64) NOT NULL DEFAULT '',
  `trade_no` VARCHAR(80) NOT NULL DEFAULT '',
  `out_trade_no` VARCHAR(64) NOT NULL DEFAULT '',
  `trade_status` VARCHAR(40) NOT NULL DEFAULT '',
  `event_kind` ENUM('payment', 'refund', 'close', 'other') NOT NULL DEFAULT 'other',
  `raw_params_json` JSON NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_alipay_notify_id` (`notify_id`),
  KEY `idx_alipay_notify_out_trade_no` (`out_trade_no`),
  KEY `idx_alipay_notify_trade_no` (`trade_no`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- 9. Alipay Order Refunds Ledger (idempotent out_request_no tracking)
CREATE TABLE IF NOT EXISTS `order_refunds` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `order_id` BIGINT UNSIGNED NOT NULL,
  `order_no` VARCHAR(40) NOT NULL,
  `out_request_no` VARCHAR(64) NOT NULL,
  `trade_no` VARCHAR(80) NULL,
  `refund_amount_cents` BIGINT UNSIGNED NOT NULL,
  `refund_reason` VARCHAR(256) NOT NULL DEFAULT '',
  `status` ENUM('pending', 'success', 'failed') NOT NULL DEFAULT 'pending',
  `fund_change` VARCHAR(8) NULL,
  `alipay_refund_status` VARCHAR(40) NULL,
  `operator_username` VARCHAR(64) NOT NULL DEFAULT 'admin',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_order_refunds_out_request_no` (`out_request_no`),
  KEY `idx_order_refunds_order_id` (`order_id`),
  CONSTRAINT `fk_order_refunds_order` FOREIGN KEY (`order_id`) REFERENCES `orders` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- 10. Order Email Notifications Ledger (idempotent post-payment email tracking & retry)
CREATE TABLE IF NOT EXISTS `email_notifications` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `order_id` BIGINT UNSIGNED NOT NULL,
  `order_no` VARCHAR(40) NOT NULL,
  `event_type` ENUM('order_delivered', 'order_paid_pending_fulfillment') NOT NULL DEFAULT 'order_delivered',
  `recipient_email` VARCHAR(160) NOT NULL,
  `subject` VARCHAR(255) NOT NULL DEFAULT '',
  `status` ENUM('pending', 'sent', 'failed', 'skipped_unconfigured') NOT NULL DEFAULT 'pending',
  `attempt_count` INT UNSIGNED NOT NULL DEFAULT 0,
  `provider_message_id` VARCHAR(255) NULL,
  `last_error` VARCHAR(500) NULL,
  `next_retry_at` DATETIME NULL,
  `sent_at` DATETIME NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_email_notif_order_event` (`order_id`, `event_type`),
  KEY `idx_email_notif_status_retry` (`status`, `next_retry_at`),
  KEY `idx_email_notif_order_no` (`order_no`),
  CONSTRAINT `fk_email_notif_order` FOREIGN KEY (`order_id`) REFERENCES `orders` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- 11. System Settings (Admin-configurable runtime preferences, e.g. site config & restock alert email)
CREATE TABLE IF NOT EXISTS `system_settings` (
  `setting_key` VARCHAR(64) NOT NULL,
  `setting_value` TEXT NOT NULL,
  `updated_by` VARCHAR(64) NOT NULL DEFAULT 'system',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`setting_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- 12. Product Stockout Restock Notifications Ledger (per-cycle dedup & retry)
CREATE TABLE IF NOT EXISTS `stockout_notifications` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `product_id` BIGINT UNSIGNED NOT NULL,
  `sku_code` VARCHAR(64) NOT NULL,
  `product_name` VARCHAR(160) NOT NULL,
  `trigger_reason` VARCHAR(64) NOT NULL DEFAULT 'order_delivered',
  `trigger_order_no` VARCHAR(40) NULL,
  `recipient_email` VARCHAR(320) NOT NULL DEFAULT '',
  `subject` VARCHAR(255) NOT NULL DEFAULT '',
  `status` ENUM('pending', 'sent', 'failed', 'skipped_unconfigured') NOT NULL DEFAULT 'pending',
  `active_cycle_flag` TINYINT UNSIGNED NULL DEFAULT 1,
  `attempt_count` INT UNSIGNED NOT NULL DEFAULT 0,
  `provider_message_id` VARCHAR(255) NULL,
  `last_error` VARCHAR(500) NULL,
  `next_retry_at` DATETIME NULL,
  `sent_at` DATETIME NULL,
  `resolved_at` DATETIME NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_stockout_prod_active_cycle` (`product_id`, `active_cycle_flag`),
  KEY `idx_stockout_status_retry` (`status`, `next_retry_at`),
  KEY `idx_stockout_created` (`created_at`),
  CONSTRAINT `fk_stockout_notif_product` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- 13. Admin Order Paid Notifications Ledger (shares admin_restock_email, idempotent & retryable)
CREATE TABLE IF NOT EXISTS `admin_order_notifications` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `order_id` BIGINT UNSIGNED NOT NULL,
  `order_no` VARCHAR(40) NOT NULL,
  `event_type` ENUM('order_delivered', 'order_paid_pending_fulfillment') NOT NULL DEFAULT 'order_delivered',
  `sku_code` VARCHAR(64) NOT NULL DEFAULT '',
  `product_name` VARCHAR(160) NOT NULL DEFAULT '',
  `quantity` INT UNSIGNED NOT NULL DEFAULT 1,
  `total_amount_cents` BIGINT UNSIGNED NOT NULL DEFAULT 0,
  `buyer_email` VARCHAR(160) NOT NULL DEFAULT '',
  `recipient_email` VARCHAR(320) NOT NULL DEFAULT '',
  `subject` VARCHAR(255) NOT NULL DEFAULT '',
  `status` ENUM('pending', 'sent', 'failed', 'skipped_unconfigured') NOT NULL DEFAULT 'pending',
  `attempt_count` INT UNSIGNED NOT NULL DEFAULT 0,
  `provider_message_id` VARCHAR(255) NULL,
  `last_error` VARCHAR(500) NULL,
  `next_retry_at` DATETIME NULL,
  `sent_at` DATETIME NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_admin_order_notif_order_event` (`order_id`, `event_type`),
  KEY `idx_admin_order_notif_status_retry` (`status`, `next_retry_at`),
  KEY `idx_admin_order_notif_created` (`created_at`),
  CONSTRAINT `fk_admin_order_notif_order` FOREIGN KEY (`order_id`) REFERENCES `orders` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- 14. Email Verification Codes (OTP for buyer registration, email-code login & password reset, anti-spam)
CREATE TABLE IF NOT EXISTS `email_verification_codes` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `email` VARCHAR(160) NOT NULL,
  `purpose` ENUM('register', 'login', 'reset_password') NOT NULL,
  `code_hash` CHAR(64) NOT NULL,
  `failed_attempts` INT UNSIGNED NOT NULL DEFAULT 0,
  `max_attempts` INT UNSIGNED NOT NULL DEFAULT 5,
  `client_ip` VARCHAR(64) NULL,
  `expires_at` DATETIME NOT NULL,
  `consumed_at` DATETIME NULL,
  `invalidated_at` DATETIME NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_evc_email_purpose_created` (`email`, `purpose`, `created_at`),
  KEY `idx_evc_expires` (`expires_at`),
  KEY `idx_evc_ip_created` (`client_ip`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- 15. Promotional Coupons (fixed amount or percentage discount, optional SKU scope)
CREATE TABLE IF NOT EXISTS `coupons` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `code` VARCHAR(40) NOT NULL,
  `name` VARCHAR(120) NOT NULL DEFAULT '',
  `discount_type` ENUM('fixed', 'percent') NOT NULL DEFAULT 'fixed',
  `discount_value` INT UNSIGNED NOT NULL,
  `min_order_cents` INT UNSIGNED NOT NULL DEFAULT 0,
  `max_uses` INT UNSIGNED NOT NULL DEFAULT 0,
  `used_count` INT UNSIGNED NOT NULL DEFAULT 0,
  `product_id` BIGINT UNSIGNED NULL,
  `status` ENUM('active', 'inactive') NOT NULL DEFAULT 'active',
  `expires_at` DATETIME NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_coupons_code` (`code`),
  KEY `idx_coupons_status_expires` (`status`, `expires_at`),
  CONSTRAINT `fk_coupons_product` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- 16. Sold-Out Product Restock Notification Subscriptions
CREATE TABLE IF NOT EXISTS `restock_subscriptions` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `product_id` BIGINT UNSIGNED NOT NULL,
  `email` VARCHAR(160) NOT NULL,
  `status` ENUM('pending', 'notified') NOT NULL DEFAULT 'pending',
  `notified_at` DATETIME NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_restock_sub_prod_status` (`product_id`, `status`),
  KEY `idx_restock_sub_email` (`email`),
  CONSTRAINT `fk_restock_sub_product` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
