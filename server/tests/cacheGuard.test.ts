import test from 'node:test';
import assert from 'node:assert/strict';
import { BloomFilter } from '../src/cache/bloomFilter.js';
import { LocalCacheProvider } from '../src/cache/cacheProvider.js';
import { CacheGuard } from '../src/cache/cacheGuard.js';
import {
  decryptCardKey,
  encryptCardKey,
  hashCardKey,
  maskCardKey,
  sanitizeSpreadsheetCell,
  signWebhookPayload,
  verifyWebhookSignature,
} from '../src/security/crypto.js';
import { buildExcelTemplateBuffer } from '../src/services/adminService.js';
import {
  amountEquals,
  centsToYuanText,
  formatAlipayTimestamp,
  isPaidTradeNotification,
  mapAlipayTradeStatus,
} from '../src/services/alipayService.js';
import nodemailer from 'nodemailer';
import {
  buildAdminOrderPaidEmailContent,
  buildOrderEmailContent,
  buildProductStockoutEmailContent,
  EmailServiceError,
  escapeHtml,
  getEmailRuntimeStatus,
  parseAdminEmailList,
  resolveEmailSiteUrl,
} from '../src/services/emailService.js';
import { isAllowedCorsOrigin } from '../src/app.js';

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
