import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { BloomFilter } from '../src/cache/bloomFilter.js';
import { LocalCacheProvider } from '../src/cache/cacheProvider.js';
import { CacheGuard } from '../src/cache/cacheGuard.js';
import {
  decryptCardKey,
  encryptCardKey,
  generateEmailVerificationCode,
  hashCardKey,
  hashEmailVerificationCode,
  maskCardKey,
  sanitizeSpreadsheetCell,
  signWebhookPayload,
  verifyEmailVerificationCodeHash,
  verifyWebhookSignature,
} from '../src/security/crypto.js';
import {
  assertAllowedVerificationEmail,
  AuthError,
  isDisposableEmailDomain,
} from '../src/services/authService.js';
import {
  AdminError,
  analyzeManualKeyBatch,
  buildExcelTemplateBuffer,
  buildProductDeleteProtectionReason,
} from '../src/services/adminService.js';
import { batchDeleteProductsSchema, productUpdateSchema } from '../src/routes/adminRoutes.js';
import {
  amountEquals,
  buildAlipayWapQuitUrl,
  centsToYuanText,
  formatAlipayTimestamp,
  isMobileUserAgent,
  isPaidTradeNotification,
  mapAlipayTradeStatus,
  resolveAlipayPayChannel,
  resolveEffectiveReturnUrl,
} from '../src/services/alipayService.js';
import { createAlipaySdk } from '../src/services/alipayConfig.js';
import nodemailer from 'nodemailer';
import {
  buildAdminOrderPaidEmailContent,
  buildAuthVerificationEmailContent,
  buildOrderEmailContent,
  buildProductStockoutEmailContent,
  EmailServiceError,
  escapeHtml,
  getEmailRuntimeStatus,
  parseAdminEmailList,
  resolveEmailSiteUrl,
  sendAuthVerificationEmail,
  setEmailTransportForTests,
} from '../src/services/emailService.js';
import { createApp, isAllowedCorsOrigin } from '../src/app.js';
import {
  DEFAULT_SITE_CONFIG,
  isSafeHttpOrRelativeUrl,
  normalizeSiteConfigInput,
  SiteConfigError,
} from '../src/services/siteSettingsService.js';
import {
  calculateOrderPricing,
  MarketingError,
  normalizeTierPricingRules,
  parseTierPricingJson,
} from '../src/services/marketingService.js';

test('BloomFilter guarantees zero false negatives and rejects unknown penetration probes', () => {
  const bf = new BloomFilter(2000, 0.005);
  const validKeys = Array.from({ length: 500 }, (_, i) => `sku:VALID-SKU-${i}`);
  for (const k of validKeys) bf.add(k);

  for (const k of validKeys) {
    assert.equal(bf.mightContain(k), true, `Expected valid key ${k} to exist`);
  }

  let rejected = 0;
  for (let i = 0; i < 500; i++) {
    if (!bf.mightContain(`sku:ATTACK-RANDOM-${i}-${Math.random()}`)) {
      rejected += 1;
    }
  }
  assert.ok(rejected >= 485, `Expected >= 97% rejection rate, got ${rejected}/500`);
});

test('CacheGuard blocks cache penetration via BloomFilter and Null-Object cache', async () => {
  const provider = new LocalCacheProvider();
  const guard = new CacheGuard(provider, 1000);
  guard.registerValidKey('sku:KNOWN-1');
  guard.registerValidKey('sku:DELETED-2');

  let dbCalls = 0;

  // 1. Key absent from Bloom Filter -> 0 DB calls
  const res1 = await guard.getOrLoad({
    cacheKey: 'product:sku:BOGUS-999',
    bloomKey: 'sku:BOGUS-999',
    loader: async () => {
      dbCalls += 1;
      return { id: 999 };
    },
  });
  assert.equal(res1, null);
  assert.equal(dbCalls, 0);
  assert.equal(guard.getMetrics().bloomRejectedPenetrations, 1);

  // 2. Key in Bloom Filter (false positive or recently deleted) -> 1 DB call, subsequent hits blocked by Null Cache
  for (let i = 0; i < 5; i++) {
    const res = await guard.getOrLoad({
      cacheKey: 'product:sku:DELETED-2',
      bloomKey: 'sku:DELETED-2',
      nullTtlSeconds: 30,
      loader: async () => {
        dbCalls += 1;
        return null;
      },
    });
    assert.equal(res, null);
  }
  assert.equal(dbCalls, 1);
  assert.equal(guard.getMetrics().nullCacheBlockedPenetrations, 4);

  await provider.close();
});

test('CacheGuard prevents cache breakdown using SingleFlight coalescing under concurrent burst', async () => {
  const provider = new LocalCacheProvider();
  const guard = new CacheGuard(provider, 1000);
  guard.registerValidKey('pid:1');

  let dbCalls = 0;
  const loader = async () => {
    dbCalls += 1;
    await new Promise((r) => setTimeout(r, 35));
    return { id: 1, stock: 42 };
  };

  // Fire 40 concurrent cache-miss reads on the exact same hot key
  const results = await Promise.all(
    Array.from({ length: 40 }, () =>
      guard.getOrLoad({
        cacheKey: 'product:id:1',
        bloomKey: 'pid:1',
        ttlSeconds: 60,
        loader,
      })
    )
  );

  assert.equal(dbCalls, 1, 'Expected SingleFlight to coalesce 40 misses into 1 DB query');
  for (const r of results) {
    assert.deepEqual(r, { id: 1, stock: 42 });
  }
  assert.equal(guard.getMetrics().singleFlightCoalescedBreakdown, 39);

  await provider.close();
});

test('LocalCacheProvider sliding-window rate limiter enforces exact quota', async () => {
  const provider = new LocalCacheProvider();
  const key = 'rl:test:127.0.0.1';

  for (let i = 0; i < 5; i++) {
    const res = await provider.slidingWindowIncrement(key, 5000, 5);
    assert.equal(res.allowed, true);
  }
  const blocked = await provider.slidingWindowIncrement(key, 5000, 5);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.remaining, 0);

  await provider.close();
});

test('AES-256-GCM card-key encryption, HMAC dedup hash, masking, webhook signing, and formula sanitization', () => {
  const plain = 'KV2026-AB9F-4412-CC88';
  const enc1 = encryptCardKey(plain);
  const enc2 = encryptCardKey(plain);

  assert.notEqual(enc1, enc2, 'Random IV must produce distinct ciphertexts');
  assert.equal(decryptCardKey(enc1), plain);
  assert.equal(decryptCardKey(enc2), plain);

  // Tampering must throw auth-tag verification error
  const tampered = enc1.slice(0, -2) + (enc1.endsWith('AA') ? 'BB' : 'AA');
  assert.throws(() => decryptCardKey(tampered));

  // Dedup hash must be deterministic and trim-normalized
  assert.equal(hashCardKey(plain), hashCardKey(`  ${plain}  `));
  assert.equal(maskCardKey(plain), 'KV20-****-CC88');

  // Webhook signature verification
  const sig = signWebhookPayload('KV20261230-11223344', 'PAY123', 4900);
  assert.equal(verifyWebhookSignature('KV20261230-11223344', 'PAY123', 4900, sig), true);
  assert.equal(verifyWebhookSignature('KV20261230-11223344', 'PAY123', 4800, sig), false);

  // Excel formula injection neutralization
  assert.equal(sanitizeSpreadsheetCell('=CMD()'), "'=CMD()");
  assert.equal(sanitizeSpreadsheetCell('+SUM(A1)'), "'+SUM(A1)");
  assert.equal(sanitizeSpreadsheetCell('SAFE-KEY-01'), 'SAFE-KEY-01');
});

test('Excel template generator produces valid non-empty XLSX buffers for both modes', async () => {
  const multiBuf = await buildExcelTemplateBuffer('multi_sku_upsert');
  const singleBuf = await buildExcelTemplateBuffer('single_sku');
  // XLSX files are ZIP containers starting with PK\x03\x04
  assert.equal(multiBuf.subarray(0, 2).toString('utf8'), 'PK');
  assert.equal(singleBuf.subarray(0, 2).toString('utf8'), 'PK');
  assert.ok(multiBuf.length > 2000);
  assert.ok(singleBuf.length > 2000);
});

test('Alipay fixed-decimal money, timestamp format, trade status mapping, and notify classification', () => {
  assert.equal(centsToYuanText(4900), '49.00');
  assert.equal(centsToYuanText(105), '1.05');
  assert.equal(amountEquals('88.80', '88.8'), true);
  assert.equal(amountEquals('88.80', '88.81'), false);

  const ts = formatAlipayTimestamp(new Date(2026, 11, 30, 9, 5, 3));
  assert.equal(ts, '2026-12-30 09:05:03');

  assert.equal(mapAlipayTradeStatus('TRADE_SUCCESS'), 'PAID');
  assert.equal(mapAlipayTradeStatus('TRADE_FINISHED'), 'PAID');
  assert.equal(mapAlipayTradeStatus('WAIT_BUYER_PAY'), 'PENDING_PAYMENT');
  assert.equal(mapAlipayTradeStatus('TRADE_CLOSED'), 'CLOSED');
  assert.equal(mapAlipayTradeStatus(undefined), 'UNKNOWN');

  assert.equal(
    isPaidTradeNotification({ trade_status: 'TRADE_SUCCESS', out_trade_no: 'KV1' }),
    true
  );
  // Refund notification must NEVER be treated as payment success even when trade_status=TRADE_SUCCESS
  assert.equal(
    isPaidTradeNotification({
      trade_status: 'TRADE_SUCCESS',
      out_biz_no: 'RF-1',
      refund_fee: '10.00',
    }),
    false
  );
});

test('Order email renderer formats delivered keys, escapes HTML safely, and serializes via nodemailer', async () => {
  assert.equal(escapeHtml('<script>"a"&\'b\'</script>'), '&lt;script&gt;&quot;a&quot;&amp;&#39;b&#39;&lt;/script&gt;');
  assert.equal(resolveEmailSiteUrl(), 'http://taotaoky.duckdns.org');
  assert.equal(resolveEmailSiteUrl('http://taotaoky.duckdns.org/'), 'http://taotaoky.duckdns.org');

  const rendered = buildOrderEmailContent({
    orderNo: 'KV20261230-AABBCCDD',
    alipayTradeNo: '2026123022001455320500999999',
    contactEmail: 'buyer@example.com',
    productName: '算力节点 <30天> 专业版',
    skuCode: 'CLOUD-PRO-30D',
    deliveryNote: '请于 30 天内激活使用',
    unitPriceCents: 4900,
    quantity: 2,
    totalAmountCents: 9800,
    paidAt: '2026-12-30T11:30:00.000Z',
    deliveredAt: '2026-12-30T11:30:02.000Z',
    createdAt: '2026-12-30T11:29:00.000Z',
    deliveredKeys: [
      {
        cardKeyId: 101,
        keyCode: 'CC30-AAAA-BBBB-1111',
        keyMask: 'CC30-****-1111',
        remark: '首月赠<VIP>',
        deliveredAt: '2026-12-30T11:30:02.000Z',
      },
      {
        cardKeyId: 102,
        keyCode: 'CC30-CCCC-DDDD-2222',
        keyMask: 'CC30-****-2222',
        remark: '',
        deliveredAt: '2026-12-30T11:30:02.000Z',
      },
    ],
    eventType: 'order_delivered',
  });

  assert.match(rendered.subject, /KV20261230-AABBCCDD/);
  assert.match(rendered.text, /CC30-AAAA-BBBB-1111/);
  assert.match(rendered.text, /CC30-CCCC-DDDD-2222/);
  assert.match(rendered.text, /¥98\.00/);
  assert.match(rendered.text, /buyer@example\.com/);
  assert.match(rendered.text, /卡密使用地址：https:\/\/www\.geminipass\.si/);
  assert.match(rendered.text, /官网地址：http:\/\/taotaoky\.duckdns\.org/);
  assert.match(rendered.html, /CC30-AAAA-BBBB-1111/);
  assert.match(rendered.html, /算力节点 &lt;30天&gt; 专业版/);
  assert.match(rendered.html, /备注：请保密使用，切勿传播/);
  assert.match(rendered.html, /href="https:\/\/www\.geminipass\.si"/);
  assert.match(rendered.html, /href="http:\/\/taotaoky\.duckdns\.org"/);
  assert.match(rendered.text, /请保密使用，切勿传播/);
  assert.equal(rendered.html.includes('<VIP>'), false);

  const latePaid = buildOrderEmailContent({
    orderNo: 'KV20261230-LATE0001',
    alipayTradeNo: '2026123022001455320500888888',
    contactEmail: 'late@example.com',
    productName: '低库存测试卡',
    skuCode: 'LOW-SKU',
    deliveryNote: '',
    unitPriceCents: 100,
    quantity: 1,
    totalAmountCents: 100,
    paidAt: '2026-12-30T11:30:00.000Z',
    deliveredAt: null,
    createdAt: '2026-12-30T11:00:00.000Z',
    deliveredKeys: [],
    eventType: 'order_paid_pending_fulfillment',
  });
  assert.match(latePaid.subject, /确认通知/);
  assert.match(latePaid.html, /等待人工补发或全额退款/);
  assert.match(latePaid.html, /href="http:\/\/taotaoky\.duckdns\.org"/);
  assert.match(latePaid.text, /官网地址：http:\/\/taotaoky\.duckdns\.org/);

  // Verify nodemailer jsonTransport serialization end-to-end
  const transport = nodemailer.createTransport({ jsonTransport: true });
  const info = await transport.sendMail({
    from: '"KEYVAULT 自动发卡中心" <noreply@keyvault.local>',
    to: 'buyer@example.com',
    subject: rendered.subject,
    text: rendered.text,
    html: rendered.html,
  });
  assert.ok(info.messageId);
  const parsed = JSON.parse(String(info.message)) as {
    to: { address: string }[];
    subject: string;
    html: string;
  };
  assert.equal(parsed.to[0].address, 'buyer@example.com');
  assert.equal(parsed.subject, rendered.subject);
  assert.match(parsed.html, /CC30-AAAA-BBBB-1111/);

  const status = getEmailRuntimeStatus();
  assert.equal(typeof status.configured, 'boolean');
  assert.equal(typeof status.port, 'number');
});

test('CORS origin validation allows configured origins, trailing-slash normalization, and proxied same-origin requests while blocking untrusted cross-origins', () => {
  // Exact & normalized configured origin (with trailing slash and comma-separated list)
  assert.equal(
    isAllowedCorsOrigin({
      origin: 'https://taotaoky.duckdns.org',
      configuredOrigins: 'https://taotaoky.duckdns.org/, http://taotaoky.duckdns.org',
      nodeEnv: 'production',
      requestProtocol: 'https',
      requestHost: 'taotaoky.duckdns.org',
    }),
    true
  );

  // Same-origin POST behind Nginx even if CLIENT_ORIGIN was left as localhost
  assert.equal(
    isAllowedCorsOrigin({
      origin: 'https://taotaoky.duckdns.org',
      configuredOrigins: 'http://127.0.0.1:3000',
      nodeEnv: 'production',
      requestProtocol: 'https',
      requestHost: 'taotaoky.duckdns.org',
    }),
    true
  );

  // TLS-terminating proxy without X-Forwarded-Proto
  assert.equal(
    isAllowedCorsOrigin({
      origin: 'https://taotaoky.duckdns.org',
      configuredOrigins: 'http://127.0.0.1:3000',
      nodeEnv: 'production',
      requestProtocol: 'http',
      requestHost: 'taotaoky.duckdns.org',
    }),
    true
  );

  // Untrusted third-party and lookalike origins remain strictly blocked
  assert.equal(
    isAllowedCorsOrigin({
      origin: 'https://evil.com',
      configuredOrigins: 'https://taotaoky.duckdns.org',
      nodeEnv: 'production',
      requestProtocol: 'https',
      requestHost: 'taotaoky.duckdns.org',
    }),
    false
  );
  assert.equal(
    isAllowedCorsOrigin({
      origin: 'https://taotaoky.duckdns.org.evil.com',
      configuredOrigins: 'https://taotaoky.duckdns.org',
      nodeEnv: 'production',
      requestProtocol: 'https',
      requestHost: 'taotaoky.duckdns.org',
    }),
    false
  );
});

test('Admin restock email list parser validates, deduplicates, clears, and rejects malformed inputs', () => {
  assert.deepEqual(parseAdminEmailList('   '), { emails: [], normalized: '' });
  assert.deepEqual(parseAdminEmailList('Admin@Example.com'), {
    emails: ['admin@example.com'],
    normalized: 'admin@example.com',
  });
  assert.deepEqual(
    parseAdminEmailList('Ops@Test.com， ops@test.com; boss@test.org'),
    {
      emails: ['ops@test.com', 'boss@test.org'],
      normalized: 'ops@test.com, boss@test.org',
    }
  );
  assert.throws(() => parseAdminEmailList('not-an-email'), EmailServiceError);
  assert.throws(
    () =>
      parseAdminEmailList(
        'a@x.com,b@x.com,c@x.com,d@x.com,e@x.com,f@x.com'
      ),
    EmailServiceError
  );
});

test('Product stockout restock email renderer formats SKU details, escapes HTML, and links to /admin', () => {
  const rendered = buildProductStockoutEmailContent({
    skuCode: 'GEMINI-PRO-30D',
    productName: 'Gemini <Pro> 会员月卡',
    category: 'AI 会员',
    priceCents: 2990,
    stockCount: 0,
    lockedCount: 0,
    soldCount: 42,
    triggerReason: 'order_delivered',
    triggerOrderNo: 'KV20270101-12345678',
    soldOutAt: '2027-01-01T06:30:00.000Z',
  });

  assert.match(rendered.subject, /商品售罄补货提醒/);
  assert.match(rendered.subject, /GEMINI-PRO-30D/);
  assert.match(rendered.text, /当前可售余额：0 张/);
  assert.match(rendered.text, /关联订单号：KV20270101-12345678/);
  assert.match(rendered.text, /http:\/\/taotaoky\.duckdns\.org\/admin/);
  assert.match(rendered.html, /Gemini &lt;Pro&gt; 会员月卡/);
  assert.equal(rendered.html.includes('<Pro>'), false);
  assert.match(rendered.html, /href="http:\/\/taotaoky\.duckdns\.org\/admin"/);
  assert.match(rendered.html, /KV20270101-12345678/);
});

test('Finished account (成品号) order email formats account-password credentials without card-key URL', () => {
  const accountEmail = buildOrderEmailContent({
    orderNo: 'KV20270101-ACC00001',
    alipayTradeNo: '2027010122001455320500222222',
    contactEmail: 'buyer_acc@example.com',
    productName: 'Gemini Pro 成品号',
    skuCode: 'GEMINI-ACC-PRO',
    deliveryNote: '请登录后及时修改密码',
    unitPriceCents: 5900,
    quantity: 1,
    productType: 'account',
    totalAmountCents: 5900,
    paidAt: '2027-01-01T08:30:00.000Z',
    deliveredAt: '2027-01-01T08:30:02.000Z',
    createdAt: '2027-01-01T08:29:00.000Z',
    deliveredKeys: [
      {
        cardKeyId: 201,
        keyCode: 'account01@example.com----Pass123456',
        keyMask: 'acco-****-3456',
        remark: '新建成品号 SKU 手动录入账号密码',
        deliveredAt: '2027-01-01T08:30:02.000Z',
      },
    ],
    eventType: 'order_delivered',
  });

  assert.match(accountEmail.subject, /成品号自动发货凭证/);
  assert.match(accountEmail.text, /已发放成品号账号密码（共 1 个）/);
  assert.match(accountEmail.text, /account01@example\.com----Pass123456/);
  assert.match(accountEmail.html, /已发放成品号账号密码（共 1 个）/);
  assert.equal(accountEmail.html.includes('geminipass.si'), false);
});

test('Admin order-paid email renderer formats delivered, account, and pending-fulfillment notifications safely', () => {
  const delivered = buildAdminOrderPaidEmailContent({
    orderNo: 'KV20270101-ADM00001',
    alipayTradeNo: '2027010122001455320500333333',
    buyerUsername: 'buyer<01>',
    buyerEmail: 'buyer01@example.com',
    productName: 'Gemini <Pro> 月卡',
    skuCode: 'GEMINI-PRO-30D',
    productType: 'card_key',
    unitPriceCents: 2990,
    quantity: 2,
    totalAmountCents: 5980,
    remainingStockCount: 3,
    deliveredKeyMasks: ['GP30-****-1111', 'GP30-****-2222'],
    paidAt: '2027-01-01T10:30:00.000Z',
    deliveredAt: '2027-01-01T10:30:01.000Z',
    createdAt: '2027-01-01T10:29:30.000Z',
    eventType: 'order_delivered',
  });

  assert.match(delivered.subject, /新订单付款成功通知/);
  assert.match(delivered.subject, /KV20270101-ADM00001/);
  assert.match(delivered.subject, /¥59\.80/);
  assert.match(delivered.text, /买家联系邮箱：buyer01@example\.com/);
  assert.match(delivered.text, /当前剩余库存：3 张/);
  assert.match(delivered.text, /GP30-\*\*\*\*-1111, GP30-\*\*\*\*-2222/);
  assert.match(delivered.text, /http:\/\/taotaoky\.duckdns\.org\/admin/);
  assert.match(delivered.html, /buyer&lt;01&gt;/);
  assert.match(delivered.html, /Gemini &lt;Pro&gt; 月卡/);
  assert.equal(delivered.html.includes('<Pro>'), false);
  assert.match(delivered.html, /href="http:\/\/taotaoky\.duckdns\.org\/admin"/);

  const pendingFulfillment = buildAdminOrderPaidEmailContent({
    orderNo: 'KV20270101-ADM00002',
    alipayTradeNo: '2027010122001455320500444444',
    buyerUsername: null,
    buyerEmail: 'guest@example.com',
    productName: 'Gemini Pro 成品号',
    skuCode: 'GEMINI-ACC-PRO',
    productType: 'account',
    unitPriceCents: 5900,
    quantity: 1,
    totalAmountCents: 5900,
    remainingStockCount: 0,
    deliveredKeyMasks: [],
    paidAt: '2027-01-01T10:40:00.000Z',
    deliveredAt: null,
    createdAt: '2027-01-01T10:20:00.000Z',
    eventType: 'order_paid_pending_fulfillment',
  });

  assert.match(pendingFulfillment.subject, /待人工补发\/退款/);
  assert.match(pendingFulfillment.text, /下单买家：游客买家/);
  assert.match(pendingFulfillment.text, /当前剩余库存：0 个（已售罄）/);
  assert.match(pendingFulfillment.html, /请尽快登录后台人工补发或退款/);
});

test('Email OTP generation, HMAC binding (email + purpose), and disposable-domain filtering prevent spam signups', () => {
  for (let i = 0; i < 20; i++) {
    const code = generateEmailVerificationCode();
    assert.match(code, /^\d{6}$/);
  }

  const hash = hashEmailVerificationCode('Alice@QQ.com', 'register', '482910');
  assert.equal(verifyEmailVerificationCodeHash('alice@qq.com', 'register', '482910', hash), true);
  // Purpose isolation: register OTP cannot be replayed on login
  assert.equal(verifyEmailVerificationCodeHash('alice@qq.com', 'login', '482910', hash), false);
  // Email isolation: OTP for alice cannot be used for bob
  assert.equal(verifyEmailVerificationCodeHash('bob@qq.com', 'register', '482910', hash), false);
  // Wrong code & malformed digest
  assert.equal(verifyEmailVerificationCodeHash('alice@qq.com', 'register', '482911', hash), false);
  assert.equal(verifyEmailVerificationCodeHash('alice@qq.com', 'register', '482910', 'not-hex'), false);

  // Legitimate real email domains allowed and normalized
  assert.equal(assertAllowedVerificationEmail('  User@QQ.COM  '), 'user@qq.com');
  assert.equal(assertAllowedVerificationEmail('buyer@163.com'), 'buyer@163.com');
  assert.equal(assertAllowedVerificationEmail('buyer@gmail.com'), 'buyer@gmail.com');

  // Disposable / throwaway temp-mail domains (including subdomains) blocked
  assert.equal(isDisposableEmailDomain('mailinator.com'), true);
  assert.equal(isDisposableEmailDomain('sub.guerrillamail.com'), true);
  assert.equal(isDisposableEmailDomain('qq.com'), false);

  assert.throws(
    () => assertAllowedVerificationEmail('spam@mailinator.com'),
    (err: unknown) => err instanceof AuthError && err.code === 'DISPOSABLE_EMAIL_NOT_ALLOWED'
  );
  assert.throws(
    () => assertAllowedVerificationEmail('bot@sub.yopmail.com'),
    (err: unknown) => err instanceof AuthError && err.code === 'DISPOSABLE_EMAIL_NOT_ALLOWED'
  );
  assert.throws(
    () => assertAllowedVerificationEmail('junk@linshi-email.com'),
    (err: unknown) => err instanceof AuthError && err.code === 'DISPOSABLE_EMAIL_NOT_ALLOWED'
  );
  assert.throws(
    () => assertAllowedVerificationEmail('admin@keyvault.local'),
    (err: unknown) => err instanceof AuthError && err.code === 'INVALID_EMAIL_DOMAIN'
  );
  assert.throws(
    () => assertAllowedVerificationEmail('not-an-email'),
    (err: unknown) => err instanceof AuthError && err.code === 'INVALID_EMAIL'
  );
});

test('Auth verification OTP email renders register/login templates cleanly and sends via nodemailer', async () => {
  const regMail = buildAuthVerificationEmailContent({
    email: 'buyer@qq.com',
    code: '654321',
    purpose: 'register',
    expiresInMinutes: 5,
    requestedAt: '2027-01-02T05:30:00.000Z',
    clientIp: '203.0.113.8<script>',
  });
  assert.match(regMail.subject, /账号注册邮箱验证码/);
  assert.match(regMail.text, /验证码：654321/);
  assert.match(regMail.text, /有效期：5 分钟/);
  assert.match(regMail.html, /654321/);
  assert.match(regMail.html, /203\.0\.113\.8&lt;script&gt;/);
  assert.equal(regMail.html.includes('<script>'), false);

  const loginMail = buildAuthVerificationEmailContent({
    email: 'buyer@qq.com',
    code: '112233',
    purpose: 'login',
    expiresInMinutes: 5,
    requestedAt: '2027-01-02T05:35:00.000Z',
  });
  assert.match(loginMail.subject, /账号登录邮箱验证码/);
  assert.match(loginMail.text, /邮箱验证码登录/);
  assert.match(loginMail.html, /112233/);

  const jsonTransport = nodemailer.createTransport({ jsonTransport: true });
  setEmailTransportForTests(jsonTransport);
  try {
    const sent = await sendAuthVerificationEmail({
      email: 'buyer@qq.com',
      code: '778899',
      purpose: 'register',
      expiresInMinutes: 5,
      requestedAt: '2027-01-02T05:40:00.000Z',
      clientIp: '127.0.0.1',
    });
    assert.ok(sent.messageId);
  } finally {
    setEmailTransportForTests(null);
  }
});

test('Auth HTTP routes strictly require 6-digit emailCode on register and email-code login', async () => {
  const app = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    const post = async (endpoint: string, payload: Record<string, unknown>) => {
      const res = await fetch(`${base}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      return { status: res.status, body: (await res.json()) as { error?: string; message?: string } };
    };

    // 1. Register missing emailCode -> rejected before touching DB
    const regNoCode = await post('/api/auth/register', {
      username: 'spam_bot_01',
      email: 'spam_bot_01@qq.com',
      password: 'Password123',
    });
    assert.equal(regNoCode.status, 400);
    assert.equal(regNoCode.body.error, 'VALIDATION_ERROR');

    // 2. Register with non-6-digit emailCode -> rejected
    const regBadCode = await post('/api/auth/register', {
      username: 'spam_bot_01',
      email: 'spam_bot_01@qq.com',
      emailCode: 'abc123',
      password: 'Password123',
    });
    assert.equal(regBadCode.status, 400);
    assert.equal(regBadCode.body.error, 'VALIDATION_ERROR');

    // 3. Send code with unsupported purpose -> rejected
    const sendBadPurpose = await post('/api/auth/email-code/send', {
      email: 'buyer@qq.com',
      purpose: 'reset',
    });
    assert.equal(sendBadPurpose.status, 400);
    assert.equal(sendBadPurpose.body.error, 'VALIDATION_ERROR');

    // 4. Email-code login with invalid code length -> rejected
    const loginBadCode = await post('/api/auth/login/email-code', {
      email: 'buyer@qq.com',
      emailCode: '1234',
    });
    assert.equal(loginBadCode.status, 400);
    assert.equal(loginBadCode.body.error, 'VALIDATION_ERROR');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Alipay PC/Mobile channel routing selects alipay.trade.wap.pay on mobile browsers and signs GET/POST payloads', () => {
  const iphoneUa =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';
  const androidUa =
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';
  const harmonyUa =
    'Mozilla/5.0 (Phone; OpenHarmony 5.0) AppleWebKit/537.36 (KHTML, like Gecko) ArkWeb/4.1.6.1 Mobile Safari/537.36';
  const winUa =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';
  const macUa =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_4) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15';

  assert.equal(isMobileUserAgent(iphoneUa), true);
  assert.equal(isMobileUserAgent(androidUa), true);
  assert.equal(isMobileUserAgent(harmonyUa), true);
  assert.equal(isMobileUserAgent(winUa), false);
  assert.equal(isMobileUserAgent(macUa), false);
  assert.equal(isMobileUserAgent(undefined), false);

  assert.equal(
    resolveAlipayPayChannel({ clientType: 'auto', userAgent: iphoneUa, mobileWapEnabled: true }),
    'wap'
  );
  assert.equal(
    resolveAlipayPayChannel({ clientType: 'auto', userAgent: winUa, mobileWapEnabled: true }),
    'page'
  );
  assert.equal(
    resolveAlipayPayChannel({ clientType: 'mobile', userAgent: winUa, mobileWapEnabled: true }),
    'wap'
  );
  assert.equal(
    resolveAlipayPayChannel({ clientType: 'pc', userAgent: iphoneUa, mobileWapEnabled: true }),
    'page'
  );
  assert.equal(
    resolveAlipayPayChannel({ clientType: 'mobile', userAgent: iphoneUa, mobileWapEnabled: false }),
    'page'
  );

  assert.equal(
    buildAlipayWapQuitUrl('https://taotaoky.duckdns.org/payment/alipay/return'),
    'https://taotaoky.duckdns.org/manage-orders?tab=pending'
  );

  // Align return_url / quit_url with trusted caller origin (prevents localhost vs 127.0.0.1 split)
  assert.equal(
    resolveEffectiveReturnUrl({
      configuredReturnUrl: 'http://127.0.0.1:3000/payment/alipay/return',
      requestOrigin: 'http://localhost:3000',
      configuredOrigins: 'http://127.0.0.1:3000',
      nodeEnv: 'development',
    }),
    'http://localhost:3000/payment/alipay/return'
  );
  // Untrusted origins are strictly ignored (no open-redirect risk)
  assert.equal(
    resolveEffectiveReturnUrl({
      configuredReturnUrl: 'https://taotaoky.duckdns.org/payment/alipay/return',
      requestOrigin: 'https://evil.example.com',
      configuredOrigins: 'https://taotaoky.duckdns.org',
      nodeEnv: 'production',
    }),
    'https://taotaoky.duckdns.org/payment/alipay/return'
  );

  // Verify real AlipaySdk RSA2 signing for alipay.trade.wap.pay (both GET URL and POST form)
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rawPriv = privateKey
    .export({ type: 'pkcs1', format: 'pem' })
    .toString()
    .replace(/-----[A-Z ]+-----/g, '')
    .replace(/\s+/g, '');
  const rawPub = publicKey
    .export({ type: 'spki', format: 'pem' })
    .toString()
    .replace(/-----[A-Z ]+-----/g, '')
    .replace(/\s+/g, '');

  const sdk = createAlipaySdk({
    mode: 'production',
    source: 'env',
    appId: '2021000000000001',
    privateKey: rawPriv,
    keyType: 'PKCS1',
    alipayPublicKey: rawPub,
    gateway: 'https://openapi.alipay.com/gateway.do',
    returnUrl: 'https://taotaoky.duckdns.org/payment/alipay/return',
  });

  const wapOptions = {
    returnUrl: 'https://taotaoky.duckdns.org/payment/alipay/return',
    bizContent: {
      out_trade_no: 'KV20270102-WAPTEST1',
      total_amount: '19.90',
      subject: '测试商品 x1',
      product_code: 'QUICK_WAP_WAY',
      quit_url: 'https://taotaoky.duckdns.org/manage-orders?tab=pending',
      time_expire: '2027-01-02 15:00:00',
    },
  };

  const wapUrl = sdk.pageExec('alipay.trade.wap.pay', 'GET', wapOptions);
  assert.ok(wapUrl.startsWith('https://openapi.alipay.com/gateway.do?'));
  const parsedUrl = new URL(wapUrl);
  assert.equal(parsedUrl.searchParams.get('method'), 'alipay.trade.wap.pay');
  assert.ok(parsedUrl.searchParams.get('sign'));
  const bizContentJson = JSON.parse(parsedUrl.searchParams.get('biz_content') || '{}') as Record<
    string,
    string
  >;
  assert.equal(bizContentJson.product_code, 'QUICK_WAP_WAY');
  assert.equal(bizContentJson.out_trade_no, 'KV20270102-WAPTEST1');
  assert.equal(bizContentJson.quit_url, 'https://taotaoky.duckdns.org/manage-orders?tab=pending');

  const wapHtml = sdk.pageExec('alipay.trade.wap.pay', 'POST', wapOptions);
  assert.match(wapHtml, /<form /);
  assert.match(wapHtml, /alipay\.trade\.wap\.pay/);
  assert.match(wapHtml, /QUICK_WAP_WAY/);
});

test('Admin productUpdateSchema validates partial SKU attribute updates without injecting defaults or accepting unknown keys', () => {
  const partial = productUpdateSchema.safeParse({
    name: 'Gemini Pro 成品号月卡',
    priceCents: 3990,
    productType: 'account',
    deliveryNote: '付款成功后立即发放成品号账号密码',
  });
  assert.equal(partial.success, true);
  if (partial.success) {
    assert.deepEqual(partial.data, {
      name: 'Gemini Pro 成品号月卡',
      priceCents: 3990,
      productType: 'account',
      deliveryNote: '付款成功后立即发放成品号账号密码',
    });
    // Ensure omitted fields are NOT silently overwritten by defaults
    assert.equal('category' in partial.data, false);
    assert.equal('status' in partial.data, false);
    assert.equal('maxPerOrder' in partial.data, false);
  }

  const full = productUpdateSchema.safeParse({
    skuCode: 'GEMINI-ACC-30D',
    name: 'Gemini 成品号 30 天',
    category: 'AI 成品号',
    description: '独立账号，支持改密',
    deliveryNote: '自动发放账号密码',
    priceCents: 4900,
    maxPerOrder: 5,
    status: 'inactive',
    productType: 'account',
    appendKeys: ['acc01@example.com----Pass1234', 'acc02@example.com----Pass5678'],
  });
  assert.equal(full.success, true);

  // Reject direct stockCount edits (inventory is append-only), invalid SKU/price/limits, and unknown fields
  assert.equal(productUpdateSchema.safeParse({ stockCount: 25 }).success, false);
  assert.equal(productUpdateSchema.safeParse({ skuCode: '非法 编码!' }).success, false);
  assert.equal(productUpdateSchema.safeParse({ priceCents: 0 }).success, false);
  assert.equal(productUpdateSchema.safeParse({ maxPerOrder: 501 }).success, false);
  assert.equal(
    productUpdateSchema.safeParse({ name: '合法名称', soldCount: 999 }).success,
    false
  );
});

test('analyzeManualKeyBatch dynamically counts unique keys, flags all duplicate keys with line numbers, and rejects malformed keys', () => {
  const clean = analyzeManualKeyBatch(
    ['KEY-AAAA-0001', '   ', 'KEY-BBBB-0002', 'KEY-CCCC-0003'],
    '卡密'
  );
  assert.equal(clean.entries.length, 3);
  assert.deepEqual(clean.duplicateInInput, []);
  assert.deepEqual(
    clean.entries.map((e) => ({ plain: e.plain, line: e.line })),
    [
      { plain: 'KEY-AAAA-0001', line: 1 },
      { plain: 'KEY-BBBB-0002', line: 3 },
      { plain: 'KEY-CCCC-0003', line: 4 },
    ]
  );

  const withDups = analyzeManualKeyBatch(
    ['KEY-DUP-0001', 'KEY-DUP-0002', 'KEY-DUP-0001', 'KEY-OK-0003', 'KEY-DUP-0002'],
    '卡密'
  );
  assert.equal(withDups.entries.length, 3);
  assert.deepEqual(withDups.duplicateInInput, [
    { key: 'KEY-DUP-0001', lines: [1, 3] },
    { key: 'KEY-DUP-0002', lines: [2, 5] },
  ]);

  assert.throws(() => analyzeManualKeyBatch(['abc'], '卡密'), AdminError);
});

test('SKU deletion schema and protection rules validate product IDs and safeguard orders/locked/sold keys', () => {
  assert.equal(batchDeleteProductsSchema.safeParse({ productIds: [1, 2, 3] }).success, true);
  assert.equal(batchDeleteProductsSchema.safeParse({ productIds: [] }).success, false);
  assert.equal(batchDeleteProductsSchema.safeParse({ productIds: [0] }).success, false);
  assert.equal(batchDeleteProductsSchema.safeParse({ productIds: [-5] }).success, false);
  assert.equal(
    batchDeleteProductsSchema.safeParse({ productIds: [1], extraField: true }).success,
    false
  );

  // Clean SKU with 0 orders, 0 locked keys, 0 sold keys is deletable
  assert.equal(
    buildProductDeleteProtectionReason({ orderCount: 0, lockedKeyCount: 0, soldKeyCount: 0 }),
    null
  );

  // Any historical order, locked key, or sold key triggers explicit protection reason
  const orderProtected = buildProductDeleteProtectionReason({
    orderCount: 2,
    lockedKeyCount: 0,
    soldKeyCount: 0,
  });
  assert.ok(orderProtected);
  assert.match(orderProtected, /2 笔关联历史订单/);
  assert.match(orderProtected, /已下架/);

  const multiProtected = buildProductDeleteProtectionReason({
    orderCount: 1,
    lockedKeyCount: 3,
    soldKeyCount: 5,
  });
  assert.ok(multiProtected);
  assert.match(multiProtected, /1 笔关联历史订单/);
  assert.match(multiProtected, /3 条待支付锁库/);
  assert.match(multiProtected, /5 条已售出/);
});

test('SiteConfig normalization validates URLs (blocking XSS schemes), sanitizes items, and clamps anti-hoarding limits', () => {
  assert.equal(isSafeHttpOrRelativeUrl('https://example.com/path', false), true);
  assert.equal(isSafeHttpOrRelativeUrl('/videos/guide.mp4', true), true);
  assert.equal(isSafeHttpOrRelativeUrl('/videos/guide.mp4', false), false);
  assert.equal(isSafeHttpOrRelativeUrl('//evil.example/a.mp4', true), false);
  assert.equal(isSafeHttpOrRelativeUrl('javascript:alert(1)', true), false);
  assert.equal(isSafeHttpOrRelativeUrl('data:text/html,<h1>x</h1>', true), false);

  const normalized = normalizeSiteConfigInput(
    {
      siteNoticeEnabled: false,
      siteNoticeTitle: '  新公告标题  ',
      siteNoticeItems: ['  条目一 ', '', '条目二'],
      supportLabel: '官方售后群',
      supportUrl: 'https://t.me/test_support',
      cardKeyUsageUrl: 'https://verify.example.com/',
      sheerIdVideoUrl: '/videos/custom-guide.mp4',
      allowGuestCheckout: false,
      maxPendingOrdersPerUser: 99,
      maxPendingOrdersPerIp: 0,
    },
    DEFAULT_SITE_CONFIG
  );

  assert.equal(normalized.siteNoticeEnabled, false);
  assert.equal(normalized.siteNoticeTitle, '新公告标题');
  assert.deepEqual(normalized.siteNoticeItems, ['条目一', '条目二']);
  assert.equal(normalized.allowGuestCheckout, false);
  assert.equal(normalized.maxPendingOrdersPerUser, 10);
  assert.equal(normalized.maxPendingOrdersPerIp, 1);

  assert.throws(
    () => normalizeSiteConfigInput({ supportUrl: 'javascript:alert(1)' }),
    SiteConfigError
  );
  assert.throws(
    () => normalizeSiteConfigInput({ cardKeyUsageUrl: '/relative-not-allowed' }),
    SiteConfigError
  );
  assert.throws(
    () => normalizeSiteConfigInput({ sheerIdVideoUrl: 'vbscript:msgbox(1)' }),
    SiteConfigError
  );
});

test('Tier pricing and coupon integer-cent calculator applies rules accurately, enforces 1-cent floor, and rejects invalid coupons', () => {
  const tiers = normalizeTierPricingRules([
    { minQty: 5, discountPercent: 85 },
    { minQty: 3, discountPercent: 95 },
  ]);
  assert.deepEqual(tiers, [
    { minQty: 3, discountPercent: 95 },
    { minQty: 5, discountPercent: 85 },
  ]);
  assert.deepEqual(parseTierPricingJson(JSON.stringify(tiers)), tiers);
  assert.throws(() => normalizeTierPricingRules([{ minQty: 1, discountPercent: 90 }]), MarketingError);
  assert.throws(
    () =>
      normalizeTierPricingRules([
        { minQty: 3, discountPercent: 95 },
        { minQty: 3, discountPercent: 90 },
      ]),
    MarketingError
  );

  // Quantity 3 @ 1000 cents = 3000 -> 95% = 2850 (tier discount 150) + fixed coupon 500 -> 2350
  const fixedRes = calculateOrderPricing({
    productId: 10,
    unitPriceCents: 1000,
    quantity: 3,
    tierPricing: tiers,
    coupon: {
      code: 'SAVE5',
      name: '立减5元',
      discountType: 'fixed',
      discountValue: 500,
      minOrderCents: 2000,
      maxUses: 10,
      usedCount: 2,
      productId: null,
      status: 'active',
      expiresAt: null,
    },
  });
  assert.equal(fixedRes.originalAmountCents, 3000);
  assert.equal(fixedRes.tierDiscountCents, 150);
  assert.equal(fixedRes.couponDiscountCents, 500);
  assert.equal(fixedRes.totalDiscountCents, 650);
  assert.equal(fixedRes.finalAmountCents, 2350);

  // Fixed coupon larger than order still preserves 1-cent (¥0.01) Alipay minimum floor
  const floorRes = calculateOrderPricing({
    productId: 10,
    unitPriceCents: 200,
    quantity: 1,
    tierPricing: [],
    coupon: {
      code: 'HUGE99',
      name: '超大额立减',
      discountType: 'fixed',
      discountValue: 9900,
      minOrderCents: 0,
      maxUses: 0,
      usedCount: 0,
      productId: 10,
      status: 'active',
      expiresAt: null,
    },
  });
  assert.equal(floorRes.finalAmountCents, 1);
  assert.equal(floorRes.couponDiscountCents, 199);

  // Percent coupon: 80% paid (8折) on 2000 -> 1600
  const pctRes = calculateOrderPricing({
    productId: 10,
    unitPriceCents: 1000,
    quantity: 2,
    tierPricing: [],
    coupon: {
      code: 'VIP80',
      name: '会员8折',
      discountType: 'percent',
      discountValue: 80,
      minOrderCents: 1000,
      maxUses: 5,
      usedCount: 4,
      productId: null,
      status: 'active',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    },
  });
  assert.equal(pctRes.finalAmountCents, 1600);
  assert.equal(pctRes.couponDiscountCents, 400);

  // Expired, product-mismatch, below-threshold, and exhausted coupons are rejected
  assert.throws(
    () =>
      calculateOrderPricing({
        productId: 10,
        unitPriceCents: 1000,
        quantity: 1,
        tierPricing: [],
        coupon: {
          code: 'EXPIRED',
          name: '已过期',
          discountType: 'fixed',
          discountValue: 100,
          minOrderCents: 0,
          maxUses: 0,
          usedCount: 0,
          productId: null,
          status: 'active',
          expiresAt: new Date(Date.now() - 60_000).toISOString(),
        },
      }),
    MarketingError
  );
  assert.throws(
    () =>
      calculateOrderPricing({
        productId: 10,
        unitPriceCents: 1000,
        quantity: 1,
        tierPricing: [],
        coupon: {
          code: 'OTHER_SKU',
          name: '限其他商品',
          discountType: 'fixed',
          discountValue: 100,
          minOrderCents: 0,
          maxUses: 0,
          usedCount: 0,
          productId: 99,
          status: 'active',
          expiresAt: null,
        },
      }),
    MarketingError
  );
  assert.throws(
    () =>
      calculateOrderPricing({
        productId: 10,
        unitPriceCents: 500,
        quantity: 1,
        tierPricing: [],
        coupon: {
          code: 'MIN10',
          name: '满10元可用',
          discountType: 'fixed',
          discountValue: 100,
          minOrderCents: 1000,
          maxUses: 0,
          usedCount: 0,
          productId: null,
          status: 'active',
          expiresAt: null,
        },
      }),
    MarketingError
  );
  assert.throws(
    () =>
      calculateOrderPricing({
        productId: 10,
        unitPriceCents: 1000,
        quantity: 1,
        tierPricing: [],
        coupon: {
          code: 'SOLDOUT',
          name: '领光了',
          discountType: 'fixed',
          discountValue: 100,
          minOrderCents: 0,
          maxUses: 5,
          usedCount: 5,
          productId: null,
          status: 'active',
          expiresAt: null,
        },
      }),
    MarketingError
  );
});

test('Reset-password OTP HMAC is purpose-isolated and renders dedicated password-reset verification email', () => {
  const email = 'buyer@example.com';
  const code = generateEmailVerificationCode();
  const resetHash = hashEmailVerificationCode(email, 'reset_password', code);

  assert.equal(verifyEmailVerificationCodeHash(email, 'reset_password', code, resetHash), true);
  assert.equal(verifyEmailVerificationCodeHash(email, 'login', code, resetHash), false);
  assert.equal(verifyEmailVerificationCodeHash(email, 'register', code, resetHash), false);

  const rendered = buildAuthVerificationEmailContent({
    email,
    purpose: 'reset_password',
    code,
    expiresInMinutes: 10,
  });
  assert.match(rendered.subject, /密码重置|重置密码/);
  assert.match(rendered.text, new RegExp(code));
  assert.match(rendered.html, new RegExp(code));
});
