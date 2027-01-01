# Ubuntu 22.04 / 24.04 生产上线部署指南（`https://taotaoky.duckdns.org`）

> 目标服务器：`47.76.140.47`（香港节点） · 域名：`taotaoky.duckdns.org`  
> 前置确认：已在阿里云安全组放行 `22`、`80`、`443`，**未放行** `3306`、`6379`、`3001` 到公网。

---

## 第 1 步：上传代码到 `/var/www/taotaoky`

在 Ubuntu 服务器上准备目录（不要上传本地 `node_modules`、`dist`、`.env`、`.alipay-sandbox.json`）：

```bash
sudo mkdir -p /var/www/taotaoky /var/log/taotaoky
sudo chown -R $USER:$USER /var/www/taotaoky /var/log/taotaoky
```

从你本地 Windows PowerShell 打包并上传源码（推荐 `tar` + `scp`，排除依赖与本地密钥）：

```powershell
# 在本地项目根目录 c:\Users\wangzhan\Desktop\gemini 执行：
tar --exclude="node_modules" --exclude="server/node_modules" --exclude="client/node_modules" --exclude="server/dist" --exclude="client/dist" --exclude=".env" --exclude=".alipay-sandbox.json" --exclude=".git" -czf taotaoky-src.tar.gz .
scp taotaoky-src.tar.gz root@47.76.140.47:/var/www/taotaoky/
```

然后在 Ubuntu 服务器解压并删除压缩包：

```bash
cd /var/www/taotaoky
tar -xzf taotaoky-src.tar.gz && rm -f taotaoky-src.tar.gz
```

---

## 第 2 步：配置生产 `.env`

```bash
cd /var/www/taotaoky
cp deploy/env.production.template .env

# 生成 3 组随机 64 位安全密钥备用
openssl rand -hex 32
openssl rand -hex 32
openssl rand -hex 32

nano .env
```

填好 MySQL 密码、随机密钥、管理员强密码、支付宝正式参数（`ALIPAY_APP_ID`、`ALIPAY_PRIVATE_KEY`、`ALIPAY_PUBLIC_KEY`、`ALIPAY_SELLER_ID`）与 SMTP 参数后保存，并收紧 `.env` 文件权限：

```bash
chmod 600 /var/www/taotaoky/.env
```

---

## 第 3 步：安装依赖、初始化数据库、编译并启动 PM2

```bash
cd /var/www/taotaoky

# 安装前后端依赖（如未安装 pnpm：npm i -g pnpm）
pnpm run install:all

# 初始化 MySQL 8.0 表结构与管理员账号
pnpm run db:init

# 构建前后端生产包（生成 client/dist 与 server/dist）
pnpm run build

# 安装并启动 PM2 守护进程（如未安装 pm2：sudo npm i -g pm2）
pm2 start deploy/ecosystem.config.cjs
pm2 save
pm2 startup
```

验证后端本地监听正常：

```bash
curl -s http://127.0.0.1:3001/api/health
```

看到 `"status":"ok"` 且 `"mode":"redis"`（若已开启 Redis）即说明后端就绪。

---

## 第 4 步：配置 Nginx 并一键签发免费 HTTPS 证书

```bash
# 1. 启用站点配置
sudo cp /var/www/taotaoky/deploy/nginx-taotaoky.conf /etc/nginx/sites-available/taotaoky
sudo ln -sf /etc/nginx/sites-available/taotaoky /etc/nginx/sites-enabled/taotaoky
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t && sudo systemctl reload nginx

# 2. 安装 Certbot 并签发 Let's Encrypt 免费 HTTPS 证书（自动配置 443 与 80->443 跳转）
sudo apt update && sudo apt install -y certbot python3-certbot-nginx
sudo certbot --nginx -d taotaoky.duckdns.org
```

验证自动续期定时任务：

```bash
sudo certbot renew --dry-run
```

---

## 第 5 步：上线 5 分钟验收与日常维护

1. 浏览器访问 `https://taotaoky.duckdns.org`，确认地址栏显示安全锁且页面加载流畅。
2. 刷新 `https://taotaoky.duckdns.org/orders` 和 `https://taotaoky.duckdns.org/manage-orders`，确认不会出现 404。
3. 管理员登录后台 → 在 **「订单与用户台账 → SMTP」** 发送一封测试邮件，并上架真实商品 SKU（删除演示测试商品）。
4. 用普通买家账号走一遍 **0.01 元实付全流程**（下单 → 支付宝付款 → 异步通知 & 回跳自动发卡 → 收到卡密邮件 → 前台余额实时扣减）。
5. 另测一笔未付款订单，确认「订单管理 → 待支付订单」5 分钟倒计时归零后自动回滚库存。

### 常用运维命令

```bash
# 查看后端实时日志
pm2 logs taotaoky-api --lines 100

# 后续代码更新重新上线
cd /var/www/taotaoky && pnpm run build && pm2 restart taotaoky-api

# 建议配置每日凌晨 3 点 MySQL 自动备份（crontab -e）
# 0 3 * * * mysqldump -u root -p'你的密码' keyvault_db | gzip > /var/backups/keyvault_$(date +\%F).sql.gz
```
