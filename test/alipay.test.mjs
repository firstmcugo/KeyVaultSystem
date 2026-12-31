import test from 'node:test';
import assert from 'node:assert/strict';
import {
  amountEquals,
  centsToYuanText,
  expectedSellerMatches,
  formatAlipayTimestamp,
  isPaidTradeNotification,
  mapAlipayTradeStatus,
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
  if (!status.configured) {
    assert.throws(() => loadAlipayRuntimeConfig(), AlipayConfigError);
  }
});
