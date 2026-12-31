# KEYVAULT 系统架构与边界处理说明

## 1. 技术栈选型与分层架构

- **前端展示层 (`client/`)**：React 18 + TypeScript + Vite + 原生 CSS Design Tokens（Dieter Rams / Braun 工业精密柜台设计系统），通过 `EventSource`（SSE）监听 `/api/stream/stock` 实现库存余额毫秒级同步刷新。
- **应用服务层 (`server/`)**：Node.js 20 + TypeScript + Express + Zod + `mysql2/promise` + `exceljs` + `ioredis`。
- **存储层 (`database/schema.sql`)**：MySQL 8.0（InnoDB 引擎，`utf8mb4_0900_ai_ci`），7 张规范化业务与审计表：
  - `users`（买家/管理员账号、登录失败计数与锁定状态）
  - `products`（卡密 SKU 规格、整数分价格、强一致库存 `stock_count`）
  - `card_keys`（AES-256-GCM 密文卡密、HMAC-SHA256 唯一去重指纹、脱敏预览、状态机）
  - `orders`（订单主表、`idempotency_key` 幂等防重、`query_secret_hash` 查单提取码）
  - `order_items`（订单-卡密 1:N 明细表，`UNIQUE(card_key_id)` 物理防一卡多发）
  - `import_batches`（Excel 批量导入批次审计表）
  - `audit_logs`（后台关键操作与安全审计表）

## 2. 防缓存穿透 / 缓存击穿 / 缓存雪崩设计 (`server/src/cache/`)

| 攻击/故障场景 | 核心防线 | 实现位置 |
|---|---|---|
| **缓存穿透**（高频查询不存在的商品 ID / SKU / 订单号） | 1. **Zod 边缘参数拦截**（非法格式/越界 ID 直接 400）<br>2. **布隆过滤器 (`BloomFilter`)**：启动预热全量有效 Key，新增 SKU/订单同步写入；不存在的 Key 零回源直接拦截<br>3. **短 TTL 空值缓存 (`__NULL__`, 45s ± 随机抖动)**：兜底布隆误判及刚删除数据 | `bloomFilter.ts`<br>`cacheGuard.ts` |
| **缓存击穿**（热门商品库存缓存失效瞬间遭遇高并发击穿 DB） | 1. **SingleFlight 进程内请求合并**：同一 Key 并发 miss 仅放行 1 个请求回源，其余共享 Promise<br>2. **分布式互斥锁 (`SET NX PX` + Lua 安全释放)**：多实例下仅 1 个节点重建缓存<br>3. **逻辑过期（SWR 异步续期）**：热点商品列表与库存采用逻辑过期，过期时立刻返回旧值并由单协程后台刷新 | `cacheProvider.ts`<br>`cacheGuard.ts` |
| **缓存雪崩**（大面积 Key 同时失效或突发流量洪峰） | 1. **随机 TTL 抖动**（`baseTTL + random(0, 20%)`）打散失效时间<br>2. **分级滑动窗口限流 (`RateLimiter`)**：区分公开浏览、下单、查单、后台登录不同阈值 | `cacheProvider.ts`<br>`rateLimiter.ts` |

> **双模同构运行**：配置 `REDIS_URL` 后自动使用 Redis + Lua 脚本 + Redis Pub/Sub（多实例 SSE 广播）；未配置 `REDIS_URL` 时自动无缝降级为同接口的进程内 `LocalCacheProvider`，全部防穿透/防击穿/限流机制与后台监控指标完整生效。

## 3. 防超卖与自动发货一致性 (`server/src/services/orderService.ts`)

1. **下单预占（两阶段锁定）**：
   - 前端自动生成 `Idempotency-Key`，重复提交直接幂等返回同一订单，绝不重复锁库。
   - 在 MySQL InnoDB 事务内执行：
     ```sql
     SELECT id FROM card_keys
     WHERE product_id = ? AND status = 'available'
     ORDER BY id ASC
     LIMIT ?
     FOR UPDATE SKIP LOCKED
     ```
   - 若实际可锁数量 `< quantity` 或商品已下架/余额不足，立即回滚并返回 `409 Conflict`（同时附最新实时库存）。
   - 锁定成功后批量置为 `status = 'locked', order_id = ?, locked_until = NOW() + 15min`，同时原子扣减 `products.stock_count`（并校验 `stock_count >= quantity`）。
   - 提交后立即刷新库存缓存并触发 SSE 全员广播，前台库存秒级扣减。
2. **支付成功自动发货（强幂等状态机）**：
   - 支付回调校验 HMAC-SHA256 签名；在事务中 `SELECT ... FROM orders WHERE order_no = ? FOR UPDATE`。
   - 若订单已为 `delivered`，直接幂等返回已发卡密，杜绝重复回调重复发货。
   - 若订单已超时/取消，拒绝发货并记录异常审计。
   - 正常支付时将预占的 `card_keys` 原子置为 `sold`，写入 `order_items`（唯一索引保证一张卡密永不被发给两笔订单），更新订单状态为 `delivered`，解密卡密返回给用户。
3. **超时未支付库存自动回收 (`server/src/workers/orderExpiryWorker.ts`)**：
   - 后台每 15 秒扫描 `status = 'pending_payment' AND expires_at < NOW()` 的订单，事务内将订单置为 `expired`，释放对应 `locked` 卡密回 `available`，回补 `products.stock_count` 并推送 SSE 恢复前台显示余额。

## 4. 关键安全与边界处理清单

- **卡密静态加密**：AES-256-GCM 随机 IV + AuthTag 落库，使用独立 `HMAC_SECRET` 计算 `key_hash` 实现跨批次去重；后台列表仅展示脱敏串（如 `KV89-****-3F9A`），点击查看明文写入 `audit_logs`。
- **后台防暴力破解**：管理员账号连续输错 5 次密码自动锁定 15 分钟；JWT 存入 `HttpOnly + SameSite=Lax` Cookie。
- **Excel 批量上传边界**：限制单文件 ≤ 5MB、单次 ≤ 10,000 行；支持 **Dry-Run 干跑校验预览**，清晰输出文件内重复、库内重复、格式错误行号及原因；支持「单商品导入卡密」与「多商品 SKU+卡密一键批量配置」两种模式；提供防公式注入的导出处理。
- **游客查单隐私边界**：查单接口受布隆过滤器与限流保护，必须提供 `订单号 + 提取密码`（或已登录买家本人 Session），避免遍历订单号泄露他人卡密。
- **卡密删除保护**：仅允许管理员作废 `available` 状态的未售卡密，严禁修改/删除 `locked` 或 `sold` 状态卡密。
