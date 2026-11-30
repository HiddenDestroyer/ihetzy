import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { recoverTypedDataAddress } from 'viem';
import { OrderSigner, orderDigest, orderRequestBody, signedTimestamp, isResendable, DOMAIN_NAME, DOMAIN_VERSION, ORDER_TYPES } from '../../src/exchange/signing.ts';
import type { Hex, OrderRoute, Side, TimeInForce } from '../../src/exchange/units.ts';

const vectors = JSON.parse(readFileSync(new URL('./vectors.json', import.meta.url), 'utf8'));

test('vectors file was produced by the Python SDK and has coverage', () => {
  assert.equal(vectors.python_sdk_version, '0.10.0');
  assert.ok(vectors.vectors.length >= 20);
  const routes = new Set(vectors.vectors.map((v: any) => v.input.route));
  const tifs = new Set(vectors.vectors.map((v: any) => v.input.time_in_force));
  assert.deepEqual([...routes].sort(), ['order_v1', 'trade_v1']);
  for (const t of ['GTC', 'GTD', 'FAK']) assert.ok(tifs.has(t));
});

test('cross-repo golden order hash (chain-client / Rust / Python) and signature', async () => {
  const g = vectors.golden_raw_order;
  const domain = { chainId: g.chain_id, exchangeContract: g.exchange_contract as Hex };
  const msg = {
    salt: 1n, maker: g.maker as Hex, tokenId: 2n, makerAmount: 100n, takerAmount: 100n, side: 0, timestamp: 0n,
    metadata: `0x${'00'.repeat(32)}` as Hex, builder: `0x${'00'.repeat(32)}` as Hex,
  };
  assert.equal(orderDigest(domain, msg), '0xf5cbbd057896816a0be9a705a90bf1f094b01af05f977658791b3e65c862c961');
  assert.equal(orderDigest(domain, msg), g.order_hash);
  // Signature over the same digest with the 0x11… key, via the signer's typed-data path.
  const { privateKeyToAccount } = await import('viem/accounts');
  const sig = await privateKeyToAccount(vectors.keys.k11).signTypedData({
    domain: { name: DOMAIN_NAME, version: DOMAIN_VERSION, chainId: domain.chainId, verifyingContract: domain.exchangeContract },
    types: ORDER_TYPES, primaryType: 'Order', message: msg,
  });
  assert.equal(sig, g.signature_k11);
});

for (const v of vectors.vectors) {
  test(`parity: ${v.name}`, async () => {
    const i = v.input;
    const signer = new OrderSigner({ privateKey: vectors.keys[i.key], depositWallet: i.deposit_wallet, domain: { chainId: i.chain_id, exchangeContract: i.exchange_contract } });
    assert.equal(signer.signerAddress, v.signer_address);
    const timestamp = BigInt(i.timestamp);
    // Route timestamp rule reproduces what the generator signed.
    const rule = v.name.endsWith('signs_expiry') ? 'expiry' : 'now';
    assert.equal(signedTimestamp(i.route as OrderRoute, i.time_in_force as TimeInForce, i.expiration_unix_seconds, { nowSeconds: 1_762_950_000, gtdRule: rule }), timestamp);
    const entry = await signer.signEntry({
      tokenId: i.token_id, side: i.side as Side, priceMicro: BigInt(i.price_micro), sharesMicro: BigInt(i.shares_micro), salt: BigInt(i.salt),
      timeInForce: i.time_in_force, postOnly: i.post_only, expirationUnixSeconds: i.expiration_unix_seconds,
      route: i.route, nowSeconds: 1_762_950_000, gtdRule: rule,
    });
    assert.equal(entry.signed.orderHash, v.order_hash);
    assert.equal(entry.signed.signature, v.signature);
    const body = orderRequestBody(entry);
    assert.deepEqual(body, v.body);
    assert.equal(JSON.stringify(body), v.body_json, 'byte-identical JSON incl. key order');
    // The EOA (not the deposit wallet) recovers from the signature.
    const recovered = await recoverTypedDataAddress({
      domain: { name: DOMAIN_NAME, version: DOMAIN_VERSION, chainId: i.chain_id, verifyingContract: i.exchange_contract },
      types: ORDER_TYPES, primaryType: 'Order',
      message: { salt: entry.signed.salt, maker: entry.signed.maker, tokenId: entry.signed.tokenId, makerAmount: entry.signed.makerAmount, takerAmount: entry.signed.takerAmount, side: entry.signed.side, timestamp: entry.signed.timestamp, metadata: entry.signed.metadata, builder: entry.signed.builder },
      signature: entry.signed.signature,
    });
    assert.equal(recovered, v.signer_address);
  });
}

test('signer rejects what the SDK rejects', async () => {
  const signer = new OrderSigner({ privateKey: vectors.keys.k01, depositWallet: '0x279640887C3806d4FBd424bb0B58F0430CE661C1', domain: { chainId: 8453, exchangeContract: '0xD06f3fA925D35077A11dB42c6614D684f10B2aD6' } });
  const base = { tokenId: '1', side: 'BUY' as Side, priceMicro: 500_000n, sharesMicro: 1_000_000n, timestamp: 0n };
  await assert.rejects(signer.signLimitOrder({ ...base, priceMicro: 0n }), /priceMicro/);
  await assert.rejects(signer.signLimitOrder({ ...base, priceMicro: 1_000_000n }), /priceMicro/);
  await assert.rejects(signer.signLimitOrder({ ...base, sharesMicro: 0n }), /sharesMicro/);
  await assert.rejects(signer.signLimitOrder({ ...base, priceMicro: 1n, sharesMicro: 999_999n }), /collateral rounds to zero/);
  await assert.rejects(signer.signLimitOrder({ ...base, timestamp: -1n }), /uint256/);
  await assert.rejects(signer.signEntry({ ...base, timeInForce: 'FAK', postOnly: true, route: 'order_v1' }), /post_only/);
  await assert.rejects(signer.signEntry({ ...base, timeInForce: 'GTD', postOnly: true, route: 'order_v1', nowSeconds: 1000, expirationUnixSeconds: 1029 }), /lead/);
  await assert.rejects(signer.signEntry({ ...base, timeInForce: 'GTC', postOnly: true, route: 'order_v1', expirationUnixSeconds: 5000 }), /only valid with GTD/);
  // random salts differ and are < 2^128
  const a = await signer.signLimitOrder(base);
  const b = await signer.signLimitOrder(base);
  assert.notEqual(a.salt, b.salt);
  assert.ok(a.salt > 0n && a.salt < 1n << 128n);
  assert.notEqual(a.orderHash, b.orderHash);
});

test('timestamp rule and resend window', async () => {
  assert.equal(signedTimestamp('trade_v1', 'GTD', 2000, { nowSeconds: 1000 }), 0n);
  assert.equal(signedTimestamp('order_v1', 'GTC', null, { nowSeconds: 1000.9 }), 1000n);
  assert.equal(signedTimestamp('order_v1', 'GTD', 2000, { nowSeconds: 1000 }), 1000n);
  assert.equal(signedTimestamp('order_v1', 'GTD', 2000, { nowSeconds: 1000, gtdRule: 'expiry' }), 2000n);
  const signer = new OrderSigner({ privateKey: vectors.keys.k01, depositWallet: '0x279640887C3806d4FBd424bb0B58F0430CE661C1', domain: { chainId: 8453, exchangeContract: '0xD06f3fA925D35077A11dB42c6614D684f10B2aD6' } });
  const e = await signer.signEntry({ tokenId: '1', side: 'BUY', priceMicro: 500_000n, sharesMicro: 1_000_000n, timeInForce: 'GTC', postOnly: true, route: 'order_v1', nowSeconds: 10_000 });
  assert.equal(isResendable(e, 10_000 + 3600), true);
  assert.equal(isResendable(e, 10_000 + 3601), false);
  assert.equal(isResendable(e, 10_000 - 241), false);
  const legacy = await signer.signEntry({ tokenId: '1', side: 'BUY', priceMicro: 500_000n, sharesMicro: 1_000_000n, timeInForce: 'GTC', postOnly: true, route: 'trade_v1' });
  assert.equal(isResendable(legacy, 10_000), false, 'timestamp 0 is never an /order/v1 envelope');
});
