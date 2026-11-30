# free signals: https://194-242-56-10.sslip.io/m/gh
"""Generate golden signing vectors from the Python agara_sdk (reference implementation).

Run it from the repo root with a Python environment that has agara_sdk 0.10.0 and eth_account 0.14:

    python test/exchange/gen_vectors.py > test/exchange/vectors.json

The keys below (0x01..01 and 0x11..11) are publicly known test keys; the wallets are synthetic.
Never put a real key here.
"""

from __future__ import annotations

import json
import sys

import agara_sdk
from eth_account import Account
from eth_account.messages import encode_typed_data
from agara_sdk.signing import (
    DOMAIN_NAME,
    DOMAIN_VERSION,
    EngineDomain,
    SignedOrderEntry,
    _ORDER_TYPES,
    sign_limit_order,
)

KEYS = {
    "k01": "0x" + "01" * 32,
    "k11": "0x" + "11" * 32,
}
DOMAINS = {
    "prod": EngineDomain(chain_id=8453, exchange_contract="0xD06f3fA925D35077A11dB42c6614D684f10B2aD6"),
    "sandbox": EngineDomain(chain_id=84532, exchange_contract="0x933740F87931741dEB8944E177C21b8F497dcDAd"),
}
# Synthetic deposit wallets (not real accounts). One lower-case to prove the body keeps the
# caller's spelling while the EIP-712 encoding is case-insensitive.
WALLET_A = "0x279640887C3806d4FBd424bb0B58F0430CE661C1"
WALLET_B = "0x00000000000000000000000000000000deadbeef"

U128_MAX = (1 << 128) - 1
BIG_TOKEN = "52114319501245915516055106046884209969926127482827954674443846427813813222426"
HEX_TOKEN = "0x" + "ab" * 32
NOW = 1_762_950_000  # fixed "now" for order_v1 vectors (2025-11-12T12:20:00Z-ish; any value works)

CASES = [
    # name, key, domain, wallet, token, side, price, shares, salt, route, tif, post_only, expiry
    ("buy_yes_gtc_trade_v1", "k01", "prod", WALLET_A, BIG_TOKEN, "BUY", 530_000, 10_000_000, 1, "trade_v1", "GTC", True, None),
    ("sell_yes_gtc_trade_v1", "k01", "prod", WALLET_A, BIG_TOKEN, "SELL", 540_000, 10_000_000, 2, "trade_v1", "GTC", True, None),
    ("buy_no_gtc_order_v1", "k01", "prod", WALLET_A, "123456789", "BUY", 460_000, 25_000_000, 3, "order_v1", "GTC", True, None),
    ("sell_no_gtc_order_v1", "k01", "prod", WALLET_A, "123456789", "SELL", 470_000, 25_000_000, 4, "order_v1", "GTC", True, None),
    ("buy_gtd_order_v1_now", "k01", "prod", WALLET_A, BIG_TOKEN, "BUY", 100_000, 1_000_000, 5, "order_v1", "GTD", True, NOW + 300),
    ("sell_gtd_trade_v1", "k01", "sandbox", WALLET_A, BIG_TOKEN, "SELL", 900_000, 1_000_000, 6, "trade_v1", "GTD", True, NOW + 3600),
    ("gtd_order_v1_signs_expiry", "k01", "sandbox", WALLET_A, BIG_TOKEN, "BUY", 200_000, 5_000_000, 7, "order_v1", "GTD", True, NOW + 120),
    ("min_price_buy", "k01", "sandbox", WALLET_A, BIG_TOKEN, "BUY", 1, 100_000_000_000, 8, "order_v1", "GTC", True, None),
    ("max_price_sell", "k01", "sandbox", WALLET_A, BIG_TOKEN, "SELL", 999_999, 1_000_000, 9, "order_v1", "GTC", True, None),
    ("one_cent_buy", "k11", "sandbox", WALLET_A, BIG_TOKEN, "BUY", 10_000, 10_000_000, 10, "trade_v1", "GTC", True, None),
    ("ninety_nine_cent_sell", "k11", "prod", WALLET_A, BIG_TOKEN, "SELL", 990_000, 10_000_000, 11, "order_v1", "GTC", True, None),
    ("floor_collateral_buy", "k11", "prod", WALLET_A, BIG_TOKEN, "BUY", 333_333, 333_333, 12, "order_v1", "GTC", True, None),
    ("floor_collateral_sell", "k11", "prod", WALLET_A, BIG_TOKEN, "SELL", 666_667, 1_234_567, 13, "trade_v1", "GTC", True, None),
    ("fak_taker_buy", "k01", "prod", WALLET_A, BIG_TOKEN, "BUY", 550_000, 2_000_000, 14, "order_v1", "FAK", False, None),
    ("fak_taker_sell", "k01", "prod", WALLET_A, BIG_TOKEN, "SELL", 450_000, 2_000_000, 15, "trade_v1", "FAK", False, None),
    ("hex_token_id", "k01", "sandbox", WALLET_A, HEX_TOKEN, "BUY", 500_000, 3_000_000, 16, "order_v1", "GTC", True, None),
    ("lowercase_wallet", "k11", "sandbox", WALLET_B, BIG_TOKEN, "SELL", 250_000, 4_000_000, 17, "order_v1", "GTC", True, None),
    ("salt_u128_max", "k01", "prod", WALLET_A, BIG_TOKEN, "BUY", 500_000, 1_000_000, U128_MAX, "order_v1", "GTC", True, None),
    ("salt_u256_large", "k01", "prod", WALLET_A, BIG_TOKEN, "SELL", 500_000, 1_000_000, (1 << 255) + 12345, "trade_v1", "GTC", False, None),
    ("big_size", "k11", "prod", WALLET_A, BIG_TOKEN, "BUY", 999_000, 9_000_000_000_000, 18, "order_v1", "GTC", True, None),
]


def token_int(token: str) -> int:
    return int(token, 16) if token.lower().startswith("0x") else int(token, 10)


def main() -> None:
    vectors = []
    for (name, key, dom, wallet, token, side, price, shares, salt, route, tif, post_only, expiry) in CASES:
        if route == "trade_v1":
            timestamp = 0
        elif tif == "GTD" and name.endswith("signs_expiry"):
            timestamp = expiry  # the documented GTD rule, which prod enforced only for a short period
        else:
            timestamp = NOW
        signed = sign_limit_order(
            private_key=KEYS[key],
            domain=DOMAINS[dom],
            deposit_wallet_address=wallet,
            token_id=token_int(token),
            side=side,
            price_micro=price,
            shares_micro=shares,
            salt=salt,
            timestamp=timestamp,
        )
        body = SignedOrderEntry(
            signed_order=signed,
            token_id=token,
            side=side,
            price_micro=price,
            shares_micro=shares,
            time_in_force=tif,
            post_only=post_only,
            expiration_unix_seconds=expiry,
        ).to_request_body()
        vectors.append({
            "name": name,
            "input": {
                "key": key,
                "domain": dom,
                "chain_id": DOMAINS[dom].chain_id,
                "exchange_contract": DOMAINS[dom].exchange_contract,
                "deposit_wallet": wallet,
                "token_id": token,
                "side": side,
                "price_micro": str(price),
                "shares_micro": str(shares),
                "salt": str(salt),
                "timestamp": str(timestamp),
                "route": route,
                "time_in_force": tif,
                "post_only": post_only,
                "expiration_unix_seconds": expiry,
            },
            "signer_address": Account.from_key(KEYS[key]).address,
            "order_hash": signed.order_hash,
            "signature": signed.signature,
            "body": body,
            "body_json": json.dumps(body, separators=(",", ":")),
        })

    # Cross-repo golden (chain-client / Rust SDK / Python SDK): raw order, not via sign_limit_order.
    golden_typed = {
        "types": _ORDER_TYPES,
        "primaryType": "Order",
        "domain": {"name": DOMAIN_NAME, "version": DOMAIN_VERSION, "chainId": 84532,
                   "verifyingContract": "0x1b42FF8DdB251074637d3A9872D72f51e3AbB23d"},
        "message": {"salt": 1, "maker": "0x279640887C3806d4FBd424bb0B58F0430CE661C1", "tokenId": 2,
                    "makerAmount": 100, "takerAmount": 100, "side": 0, "timestamp": 0,
                    "metadata": "0x" + "00" * 32, "builder": "0x" + "00" * 32},
    }
    golden = Account.sign_message(encode_typed_data(full_message=golden_typed), private_key=KEYS["k11"])
    out = {
        "generator": "test/exchange/gen_vectors.py",
        "python_sdk_version": agara_sdk.__version__,
        "keys": KEYS,
        "golden_raw_order": {
            "chain_id": 84532,
            "exchange_contract": "0x1b42FF8DdB251074637d3A9872D72f51e3AbB23d",
            "maker": "0x279640887C3806d4FBd424bb0B58F0430CE661C1",
            "salt": "1", "token_id": "2", "maker_amount": "100", "taker_amount": "100", "side": 0, "timestamp": "0",
            "order_hash": "0x" + golden.message_hash.hex(),
            "signature_k11": "0x" + golden.signature.hex(),
        },
        "vectors": vectors,
    }
    json.dump(out, sys.stdout, indent=2)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
