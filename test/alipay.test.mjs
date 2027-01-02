import test from 'node:test';
import assert from 'node:assert/strict';
import {
  amountEquals,
  buildAlipayWapQuitUrl,
  centsToYuanText,
  expectedSellerMatches,
  formatAlipayTimestamp,
  isMobileUserAgent,
  isPaidTradeNotification,
  mapAlipayTradeStatus,
  resolveAlipayPayChannel,
  resolveEffectiveReturnUrl,
} from '../server/dist/server/src/services/alipayService.js';
import {
  AlipayConfigError,
  getPublicAlipayStatus,
  loadAlipayRuntimeConfig,
} from '../server/dist/server/src/services/alipayConfig.js';

test('Alipay Web Pay fixed-decimal amount and timestamp formatting', () => {
  assert.equal(centsToYuanText(4900), '49.00');
  assert.equal(centsToYuanText(1), '0.01');
  assert.equal(amountEquals('49.00', '49'), true);
  assert.equal(amountEquals('49.00', '49.01'), false);
  assert.equal(formatAlipayTimestamp(new Date(2026, 11, 30, 16, 45, 9)), '2026-12-30 16:45:09');
});

test('Alipay trade status mapping and async notify classification', () => {
  assert.equal(mapAlipayTradeStatus('TRADE_SUCCESS'), 'PAID');
  assert.equal(mapAlipayTradeStatus('TRADE_FINISHED'), 'PAID');
  assert.equal(mapAlipayTradeStatus('WAIT_BUYER_PAY'), 'PENDING_PAYMENT');
  assert.equal(mapAlipayTradeStatus('TRADE_CLOSED'), 'CLOSED');
  assert.equal(mapAlipayTradeStatus(''), 'UNKNOWN');

  assert.equal(
    isPaidTradeNotification({ trade_status: 'TRADE_SUCCESS', out_trade_no: 'KV-1' }),
    true
  );
  assert.equal(
    isPaidTradeNotification({
      trade_status: 'TRADE_SUCCESS',
      out_biz_no: 'RF-1',
      refund_fee: '49.00',
    }),
    false
  );
  assert.equal(
    expectedSellerMatches(
      {
        mode: 'sandbox',
        source: 'env',
        appId: '2021000000000000',
        privateKey: 'k',
        alipayPublicKey: 'p',
        gateway: 'https://openapi-sandbox.dl.alipaydev.com/gateway.do',
        sellerId: '2088102100000000',
        returnUrl: 'http://localhost:5173/payment/alipay/return',
      },
      '2088102100000000',
      undefined
    ),
    true
  );
});

test('Alipay config loader fails explicitly when credentials are unconfigured without falling back to placeholders', () => {
  const status = getPublicAlipayStatus();
  assert.equal(status.returnUrl.endsWith('/payment/alipay/return'), true);
  assert.equal(typeof status.mobileWapEnabled, 'boolean');
  if (!status.configured) {
    assert.throws(() => loadAlipayRuntimeConfig(), AlipayConfigError);
  }
});

test('Alipay mobile WAP channel resolution and quit_url generation', () => {
  assert.equal(
    isMobileUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148'),
    true
  );
  assert.equal(
    isMobileUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/125.0.0.0'),
    false
  );
  assert.equal(
    resolveAlipayPayChannel({
      clientType: 'auto',
      userAgent: 'Mozilla/5.0 (Linux; Android 14) Mobile Safari/537.36',
      mobileWapEnabled: true,
    }),
    'wap'
  );
  assert.equal(
    resolveAlipayPayChannel({
      clientType: 'pc',
      userAgent: 'Mozilla/5.0 (Linux; Android 14) Mobile Safari/537.36',
      mobileWapEnabled: true,
    }),
    'page'
  );
  assert.equal(
    buildAlipayWapQuitUrl('http://localhost:5173/payment/alipay/return'),
    'http://localhost:5173/manage-orders?tab=pending'
  );
  assert.equal(
    resolveEffectiveReturnUrl({
      configuredReturnUrl: 'http://127.0.0.1:3000/payment/alipay/return',
      requestOrigin: 'http://localhost:3000',
      configuredOrigins: 'http://127.0.0.1:3000',
      nodeEnv: 'development',
    }),
    'http://localhost:3000/payment/alipay/return'
  );
  assert.equal(
    resolveEffectiveReturnUrl({
      configuredReturnUrl: 'https://taotaoky.duckdns.org/payment/alipay/return',
      requestOrigin: 'https://evil.com',
      configuredOrigins: 'https://taotaoky.duckdns.org',
      nodeEnv: 'production',
    }),
    'https://taotaoky.duckdns.org/payment/alipay/return'
  );
});
