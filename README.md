# KEYVAULT — 精密数字卡密自动发卡交易系统

基于 **React 18 + TypeScript + Express + MySQL 8.0 + Redis/同构双模缓存防线** 构建的数字卡密交易与自动发卡平台，前台与后台视觉遵循 **Dieter Rams / Braun** 精密工业亮色柜台设计系统。

## 快速启动步骤

### 1. 配置环境变量
复制 `.env.example` 为 `.env` 并填写本机 MySQL 8.0 密码（以及生产密钥）：
```powershell
Copy-Item .env.example .env
```
编辑 `.env` 中的 `MYSQL_PASSWORD`（如需连接 Redis，再设置 `REDIS_URL=redis://127.0.0.1:6379` 或运行 `docker compose up -d redis`；留空则自动启用同构本地布隆/互斥锁/限流缓存层）。

### 2. 初始化 MySQL 8.0 数据库与演示库存
```powershell
pnpm run db:init
```
该命令会自动执行 `database/schema.sql` 建库建表，并写入：
- 初始管理员账号（按 `.env` 中 `ADMIN_USERNAME` / `ADMIN_PASSWORD`，默认 `admin` / `Admin@KeyVault2026`，**管理后台入口不显示在主页上，请点击右上角「账号登录」输入管理员账号密码自动进入后台**）
- 演示买家账号：`demo_buyer` / `Buyer@2026`
- 6 个示范卡密规格（全部持久化于 MySQL，涵盖「现货充足」「低库存预警」「0 库存不可下单」，所有卡密均经 AES-256-GCM 加密入库）及 1 笔示例支付宝订单
- 支付渠道严格限定为 **仅限支付宝（`alipay`）**

### 3. 启动前后端开发服务
打开两个终端分别运行：
```powershell
# 终端 1：启动后端 API 与 SSE 实时推送服务 (http://127.0.0.1:3001)
pnpm run dev:server

# 终端 2：启动前端交易前台与后台管理界面 (http://127.0.0.1:3000)
pnpm run dev:client
```

### 4. 运行自动化测试与生产构建
```powershell
pnpm run test:server
pnpm run build
```

## 核心目录说明
- [ARCHITECTURE.md](ARCHITECTURE.md)：架构设计、防缓存穿透/击穿/雪崩与并发防超卖详解
- `database/schema.sql`：MySQL 8.0 7 张表结构与唯一索引约束
- `server/src/cache/`：布隆过滤器、双模缓存（Redis + Local）、SingleFlight/互斥锁/逻辑过期、滑动窗口限流
- `server/src/services/`：目录缓存、原子下单与自动发货、Excel 模板生成与干跑/事务批量导入、审计日志
- `client/src/`：前台实时发卡柜台、自助查单提取、管理员鉴权与 5 大后台模块
