# A_market.md: Bittensor subnet market data and economics (verified on the live chain)

**Provenance.** Everything below was checked on 2026-12-20 against `wss://entrypoint-finney.opentensor.ai:443` (node-subtensor `spec_version` 600, metadata v16, blocks #9,768,116 to #9,768,208; chain timestamp 2026-12-21T03:12Z) and `wss://archive.chain.opentensor.ai:443`. I then read the Rust source in `github.com/opentensor/subtensor` on branch `main` (runtime `spec_version` 601, one version ahead of live) to confirm what each value means. Section 3.4 notes one place where `main` and live differ.

**Scripts.** All scripts are in `C:/Users/Administrator/AppData/Local/Temp/2/claude/s/480798674204/scratchpad/probe/`, and each has a matching `*_out.txt` output file.

| script | what it covers |
|---|---|
| `a_1_meta.mjs` | runtime-API metadata dump; output is `a_meta_out.txt` |
| `a_2_dynamic.mjs` | `getAllDynamicInfo` |
| `a_3_price.mjs` | prices |
| `a_4_slip.mjs` | simulated swaps |
| `a_5_storage.mjs` | storage list; output is `a_storage_out.txt` |
| `a_6_flow.mjs` | flows and emissions |
| `a_7_hist.mjs` | history and archive access |
| `a_8_mcap.mjs` | market caps |
| `a_9_flowcheck.mjs` | checks flow counters against events |
| `a_10_life.mjs` | subnet lifecycle |
| `a_12_edge.mjs` | edge cases |
| `a_13_supply.mjs` | where alpha supply sits |
| `a_14_ema.mjs` | EMA price speed |
| **`a_snapshot.mjs`** | **reference implementation of the per-subnet snapshot** |
| `a_11_diff.mjs` | 24-hour deltas via the archive |

**Units.** 1 TAO = 1e9 rao. Alpha also has 9 decimals. I confirmed this: buying with 1e9 rao (1 TAO) returned 23.88e9 alpha units at a price of 0.04187 TAO per alpha.

---

## 0. Summary for the backend

1. **Read everything for one snapshot at a single block.** Use `const at = await api.at(finalizedHash)`. 23 requests run in parallel: 6 runtime-API calls, 12 storage-map scans, 4 single-value storage reads and the block header. One more read fetches the default fee. All 142 subnets take about 0.5 s. The raw `getAllDynamicInfo` response is about 61 KB and takes 50–70 ms.
2. **Spot price** comes from `swapRuntimeApi.currentAlphaPriceAll()`. Each entry is `{netuid, price: u64}`, and `price / 1e9` is TAO per alpha (rounded down to 1e-9).
   - The pool is a weighted (Balancer-style) pool: `p = (1 − w)/w · tao_in/alpha_in`, where `w = swap.swapBalancer(netuid).quote` (a Perquintill; today between 0.4999996 and 0.5).
   - `tao_in/alpha_in` is within 1.5e-6 of the true price today, but it is not how the chain defines the price.
3. **A subnet's TAO emission** = `getBlockEmission()` (0.5 TAO per block) × `final_weight` from `getAllEmissionGateInfo` (a U64F64 value). This equals `tao_in_emission + SubnetExcessTao`.
   - `dynamic_info.emission` is hard-coded to 0.
   - `tao_in_emission` alone is only about 40% of the emission. The other ~60% (about 2,160 TAO/day across the network) is the protocol buying alpha ("chain buys").
4. **What decides each subnet's share of emission:**
   - The base is the subnet's **slow EMA price** (`moving_price`).
   - That price is reduced in proportion to recent buys that have not yet "matured" (λ = 1).
   - A Hill gate then suppresses subnets whose share is below that of the 48th-ranked subnet (exponent h = 3).
   - Net-TAO-flow EMA **no longer** affects emission. That code path is unused, and `SubnetEmaTaoFlow` has not changed since block 8,466,530. The chain still computes a "credited flow" for every subnet, but the gate that would use it is switched off.
5. **Market cap.** Show two values:
   - The btcli convention, `p × (alpha_in + alpha_out)`.
   - A trader-facing **circulating** value, `p × (alpha_out − SubnetProtocolAlpha − AlphaAssets.AlphaBurned)`. The subtraction matters because `alpha_out` still counts burned alpha and alpha owned by the protocol. Together these are 22–42% of `alpha_out` on the 10 largest subnets.
   - FDV is `p × 21,000,000`.
6. **TAO/USD is on chain.** `subtensorModule.taoUsdPrice()` returns `{accepted, feed, fedAt}` as u64 values in USD × 1e9 per TAO. An oracle posts a new value every 25 blocks. It was about $168 during these checks.
7. **Slippage.** The runtime's simulated swaps are exact. An offline Balancer formula with fee `floor(amount·33/65535)` matches them to 1e-6, so depth and slippage tables can be computed locally.
8. **24-hour metrics** (volume, net flow, price change): subtract the cumulative counters `subnet_volume` and `SubnetTaoFlow` between two snapshots. The archive node returned the state from 7,200 blocks earlier (24 h) in about 0.5 s.
9. **Never call `.toNumber()` on u64 or u128 values.** It throws above 2^53, for example on total issuance or root volume. `.toJSON()` returns hex strings for large values. Use `.toBigInt()`.
10. **Pools are taxed 18% a year** (`PoolLiquidityTaxBps` = 1,800). Each block, matching fractions of `tao_in` and `alpha_in` are burned, so the price does not move. Without new inflows, pool depth shrinks about 0.054% per day. Network-wide that is about 0.138 TAO/block (derived), which accounts for most of the TAO burned each block (§5, §6.5).

---

## 1. `api.call.subnetInfoRuntimeApi.getAllDynamicInfo()`

### 1.1 Call facts (verified)
- **Signatures:** `get_all_dynamic_info() -> Vec<Option<DynamicInfo>>` takes no arguments. The single-subnet version is `get_dynamic_info(netuid: u16) -> Option<DynamicInfo>`; it returns `None` for a netuid that does not exist (tested with 999).
- **Timing.** The raw call `api.rpc.state.call('SubnetInfoRuntimeApi_get_all_dynamic_info', '0x', hash)` returns **61,002 bytes** (cold call 158 ms). The decoded `api.call…getAllDynamicInfo()` takes **51–69 ms** once the connection is warm; on the archive node it takes 141–143 ms.
- **Row count.** There are **142 rows, netuid 0..141 with no gaps, and no `None`.** Today the vector index equals the netuid.
  - The runtime builds the vector from `SubnetState::iter_keys()`. Keys are u16 with an Identity hasher, so the order is ascending as long as netuids stay below 256.
  - After a subnet is dissolved there will be gaps, so always key rows by the `netuid` field, never by vector position.
  - `None` would appear only if a subnet became non-reportable during the call.
  - Slots: `SubnetLimit` = 160, `TotalNetworks` = 142.
- **Lifecycle** (`subtensorModule.subnetState`: an `Option` of `Registered | Started | PendingDissolution | Dissolving`):
  - **139 subnets are `Started`.**
  - **3 are `Registered`: 109, 138 and 140.** Their owners have not yet made the "start call" that switches on emissions. They have no `FirstEmissionBlockNumber`, `moving_price = 0`, `alpha_out_emission = 0`, and they are left out of the emission-gate list. They still have a tradable pool.
  - Emission is disabled (`SubnetEmissionEnabled = false`) on **35, 95 and 104**. They appear in the gate list with `final_weight = 0`.

### 1.2 Fields: exact order, SCALE type, unit (struct `pallet_subtensor::rpc_info::dynamic_info::DynamicInfo`)

| # | field (camelCase in polkadot.js) | SCALE type [Rust typeName] | unit and meaning (verified) | sample, SN64 Chutes @#9,768,133 |
|---|---|---|---|---|
| 1 | netuid | Compact<u16> [Compact<NetUid>] | subnet id | 64 |
| 2 | owner_hotkey (`ownerHotkey`) | AccountId32 | SS58 (`SubnetOwnerHotkey`) | 5CS3g6nVJM6ouns8n9buN9CzFf2C1YDHVcVGRcxoirKs2xbV |
| 3 | owner_coldkey (`ownerColdkey`) | AccountId32 | SS58 (`SubnetOwner`) | 5FRYKhbmfXPDoHdUUDMx27E3HuMvAzwjzFMMq3rNurUhAyS9 |
| 4 | subnet_name | Vec<Compact<u8>> | UTF-8 bytes, each wrapped in Compact | [67,104,117,116,101,115] → "Chutes" |
| 5 | token_symbol | Vec<Compact<u8>> | UTF-8 bytes (multi-byte) | [216,180] → "ش" |
| 6 | tempo | Compact<u16> | blocks between epochs | 360 |
| 7 | last_step | Compact<u64> | block of the last epoch (`LastMechansimStepBlock`) | 9,767,923 |
| 8 | blocks_since_last_step | Compact<u64> | current block − last_step | 210 |
| 9 | emission | Compact<u64> | **always 0 (hard-coded in source)** | 0 |
| 10 | alpha_in | Compact<u64> [AlphaBalance] | alpha (in rao) held in the pool (`SubnetAlphaIn`) | 3,418,378,190,821,320 → 3,418,378.19 α |
| 11 | alpha_out | Compact<u64> [AlphaBalance] | alpha (in rao) outside the pool (`SubnetAlphaOut`); includes staked, protocol-owned **and burned** alpha (see §6.1) | 3,561,420.69 α |
| 12 | tao_in | Compact<u64> [TaoBalance] | TAO (in rao) held in the pool (`SubnetTAO`) | 178,881,190,694,614 → 178,881.19 TAO |
| 13 | alpha_out_emission | Compact<u64> [AlphaBalance] | alpha minted to owner, validators and miners **in the last block** | 1,000,000,000 = 1 α/block |
| 14 | alpha_in_emission | Compact<u64> [AlphaBalance] | alpha added to the pool in the last block | 128,507,684 = 0.1285 α |
| 15 | tao_in_emission | Compact<u64> [TaoBalance] | TAO added to the pool in the last block; **does not include chain buys** | 6,724,709 = 0.00672 TAO |
| 16 | pending_alpha_emission | Compact<u64> [AlphaBalance] | `PendingValidatorEmission + PendingServerEmission` built up since the last epoch | 161,136,183,983 = 161.14 α |
| 17 | pending_root_emission | Compact<u64> [TaoBalance] | **always 0 (hard-coded)** | 0 |
| 18 | subnet_volume | Compact<u128> | cumulative TAO (rao) traded since the subnet launched, both directions **plus protocol chain buys** | 5,269,912,854,679,102 → 5,269,912.85 TAO |
| 19 | network_registered_at | Compact<u64> | registration block | 4,531,295 |
| 20 | subnet_identity | Option<SubnetIdentityV3> | 8 byte fields: `subnet_name, github_repo, subnet_contact, subnet_url, discord, description, logo_url, additional` (all `Vec<u8>` UTF-8) | {"subnetName":"Chutes","githubRepo":"https://github.com/chutesai/chutes",…} |
| 21 | moving_price | FixedI128 `{bits: i128}` [I96F32] | **slow EMA price**, TAO per alpha = `bits / 2^32` | bits 228,265,530 → 0.0531472 |

On this chain, `emission` (field 9) and `pending_root_emission` (field 17) are useless. I confirmed both in `rpc_info/dynamic_info.rs` (`emission: 0.into()`, `pending_root_emission: TaoBalance::ZERO`).

### 1.3 Samples (from `a_2_out.txt`, #9,768,133)

**netuid 0 (root):**

```
netuid 0, owner hot=cold 5C4hrfjw9DjXZTzV3MwzrrAr9P1MJhSrvWGWqi1eSuyUpnhM, name "root", symbol "Τ" ([206,164]),
tempo 100, lastStep 4,919,910 (root no longer runs epochs), blocksSinceLastStep 4,848,223, emission 0,
alphaIn 1,182,063,739,303,721 (meaning for root unclear), alphaOut = taoIn = 5,717,891,179,653,172 (= total root stake 5,717,891 TAO),
all *_emission fields 0, pending* 0, subnetVolume 61,610,551,138,089,673 (61.6M TAO), networkRegisteredAt 0,
subnetIdentity null, movingPrice.bits 0
```

Root is a 1:1 stake ledger, not a pool. Its price is fixed at 1.0. Do not compute market cap or depth for root.

**netuid 1 (Apex):**

```
tempo 99, lastStep 9,768,059, blocksSinceLastStep 74, emission 0, alphaIn 4,076,147,904,254,561, alphaOut 2,538,869,511,582,440,
taoIn 19,832,132,538,635 (19,832 TAO), alphaOutEmission 1,000,000,000, alphaInEmission 134,640,044, taoInEmission 655,079,
pendingAlphaEmission 56,595,298,880, pendingRootEmission 0, subnetVolume 869,385,160,828,089, networkRegisteredAt 1,497,824,
identity {subnetName "Apex", githubRepo "https://github.com/macrocosm-os/apex", subnetContact "hello@macrocosmos.ai",
subnetUrl "https://apex.macrocosmos.ai", discord "https://discord.gg/bvBDat3Gy", description "The general intelligence platform",
logoUrl "https://www.macrocosmos.ai/images/mc_logo_black.png", additional ""}, movingPrice.bits 20,923,837 → 0.0048717
```

**netuid 120 (Affine):**

```
tempo 360, alphaIn 1,756,309,605,834,589, alphaOut 3,247,144,006,290,733, taoIn 73,507,478,705,131 (73,507 TAO),
alphaOutEmission 1e9, alphaInEmission 170,607,691, taoInEmission 7,140,503, pendingAlphaEmission 7,379,865,
subnetVolume 1,716,195,559,322,869, networkRegisteredAt 5,749,344, movingPrice.bits 179,753,868 → 0.0418522
```

**Network totals** (same block): Σ `tao_in` (excluding root) = 1,832,018 TAO. Σ `tao_in_emission` = 0.20005 TAO/block. Distinct `alpha_out_emission` values are {0, 1e9}: 1 α per block for every started subnet. No subnet has reached its alpha halving, which happens at 10.5M alpha issued.

### 1.4 Decoding (code run in `a_2_dynamic.mjs` and `a_snapshot.mjs`)

```js
const d = (await api.call.subnetInfoRuntimeApi.getAllDynamicInfo())[64].unwrap();   // Option -> struct
// Vec<Compact<u8>> -> string (works for multi-byte symbols such as "ش", "Τ", "𑀀")
const vecCompactU8ToStr = (v) => Buffer.from(v.toArray().map((c) => c.toNumber())).toString('utf8');
vecCompactU8ToStr(d.subnetName);   // "Chutes"
vecCompactU8ToStr(d.tokenSymbol);  // "ش"
// (equivalent) d.subnetName.toJSON() gives a plain number array -> Buffer.from(arr).toString('utf8')
// Option<SubnetIdentityV3>; each field is Bytes (toJSON gives hex, toHuman gives text when printable)
const bytesToStr = (b) => Buffer.from(b.toU8a(true)).toString('utf8');
const identity = d.subnetIdentity.isSome
  ? Object.fromEntries([...d.subnetIdentity.unwrap().entries()].map(([k, v]) => [k, bytesToStr(v)]))
  : null;
// numbers: ALWAYS toBigInt() (toNumber() throws above 2^53; toJSON() returns hex for big values)
const rao = (big) => Number(big) / 1e9;
const taoIn = rao(d.taoIn.toBigInt());                               // 178881.19 TAO
const movingPrice = Number(d.movingPrice.bits.toBigInt()) / 2 ** 32; // I96F32 -> 0.05314
```

To print the field list and types from metadata (excerpt of `a_1_meta.mjs`):

```js
const md = api.runtimeMetadata.asLatest;          // v16
const lookup = api.registry.lookup;
for (const a of md.apis) {
  if (a.name.toString() !== 'SubnetInfoRuntimeApi') continue;
  for (const m of a.methods) {
    const inputs = m.inputs.map((i) => `${i.name.toString()}: ${lookup.getTypeDef(i.type).type}`).join(', ');
    console.log(`${m.name}(${inputs}) -> ${lookup.getTypeDef(m.output).type}`, m.docs.map(String).join(' | '));
  }
}
// struct fields of a type id: lookup.getSiType(id).def.asComposite.fields -> {name, type, typeName}
```

---

## 2. Price

### 2.1 Shapes
- `swapRuntimeApi.currentAlphaPriceAll() -> Vec<SubnetPrice { netuid: u16, price: u64 }>` returns 142 entries, the same netuid set as dynamic info, in 48–51 ms. Example: `[{"netuid":0,"price":1000000000},{"netuid":1,"price":4865412},{"netuid":2,"price":2894249},…]`.
- `swapRuntimeApi.currentAlphaPrice(netuid: u16) -> u64`.
- **Units.** The runtime computes `price = floor(current_price(U64F64) × 1e9)`, which is rao of TAO per whole alpha. Divide by 1e9 to get TAO per alpha. I confirmed the rounding-down with exact BigInt arithmetic on SN80, 16, 107 and 1.
- **Root** returns 1,000,000,000 (1.0), and simulated root swaps are 1:1 with no fee.
- **A netuid that does not exist (999) also returns 1,000,000,000.** There is no error. This is a gotcha.
- A pool with zero alpha reserve returns 0.

### 2.2 Comparison (#9,768,143, from `a_3_out.txt`)

| netuid | API spot | tao_in/alpha_in | weighted formula | quote weight w | moving_price (slow EMA) | fast EMA |
|---|---|---|---|---|---|---|
| 0 | 1.000000000 | (4.84, meaningless) | n/a | n/a | 0 | n/a |
| 1 | 0.004865412 | 0.004865413 | 0.004865413 | 0.5000000 | 0.004871692 | 0.004865753 |
| 2 | 0.002894249 | 0.002894250 | 0.002894250 | 0.5000000 | 0.002896578 | 0.002894739 |
| 3 | 0.017791655 | 0.017791655 | 0.017791655 | 0.5000000 | 0.017275041 | 0.017740588 |
| 4 | 0.049003246 | 0.049003245 | 0.049003247 | 0.5000000 | 0.049028915 | 0.049025573 |
| 8 | 0.037513664 | 0.037513664 | 0.037513665 | 0.5000000 | 0.037064113 | 0.037405863 |
| 9 | 0.024537331 | 0.024537331 | 0.024537332 | 0.5000000 | 0.024795069 | 0.024581937 |
| 19 | 0.007054462 | 0.007054462 | 0.007054463 | 0.5000000 | 0.007054240 | 0.007054210 |
| 51 | 0.094395189 | 0.094395184 | 0.094395189 | 0.5000000 | 0.094595954 | 0.094392891 |
| 64 | 0.052329426 | 0.052329425 | 0.052329427 | 0.5000000 | 0.053144863 | 0.052515860 |
| 120 | 0.041853611 | 0.041853608 | 0.041853612 | 0.5000000 | 0.041852211 | 0.041833456 |
| 109 (not started) | 0.004320283 | 0.004320283 | 0.004320283 | 0.5 | 0 | 0.004320279 |
| 141 (1.3 days old) | 0.024732931 | 0.024732932 | 0.024732932 | 0.5000000 | **0.001533066** | 0.024805963 |

- Across all subnets, the largest relative error is 1.43e-6 for `tao_in/alpha_in` and 8.4e-7 for the weighted formula. The 8.4e-7 is just the API rounding down to 1e-9.
- Quote weights range from 0.4999996425 (SN80) to 0.5.
- An exact BigInt check (#9,768,170) on SN80 gave API 0.010560587, weighted 0.010560587447 and naive 0.010560572343. `floor(weighted·1e9) == API` held on all 4 subnets tested.

### 2.3 Which number is "spot"

**Use `currentAlphaPriceAll()`.** It is exactly what the swap code uses. The pool is a **Balancer weighted pool** (`pallets/swap/src/pallet/balancer.rs`), with x = alpha reserve (base) and y = TAO reserve (quote):

`p = (w_base · y) / (w_quote · x) = ((1 − q)/q) · tao_in / alpha_in`, where `q = swap.swapBalancer(netuid).quote` (Perquintill: parts per 1e18).

The weights move slightly away from 0.5 when the protocol injects liquidity that is not proportional to the pool. That is why `tao_in/alpha_in` is close to the spot price but not the definition. For more precision than 1e-9, either compute from reserves and weights as below, or use `lendingRuntimeApi.marketV2(n).spotPrice` (FixedU128 U64F64, `bits / 2^64`; SN1 0.004865412903 = API 0.004865412).

```js
// exact spot from reserves (a_8_mcap.mjs)
function spotFromReserves(taoInRao, alphaInRao, quotePerquintill) {
  const ONE = 10n ** 18n;
  const q = quotePerquintill ?? ONE / 2n;
  const num = (ONE - q) * taoInRao * 10n ** 18n;
  const den = q * alphaInRao;
  return Number(num / den) / 1e18;          // TAO per alpha
}
const bal = await api.query.swap.swapBalancer(80);          // {quote: Perquintill}
spotFromReserves(d.taoIn.toBigInt(), d.alphaIn.toBigInt(), bal.quote.toBigInt());
// simplest: const prices = await api.call.swapRuntimeApi.currentAlphaPriceAll();
//           const spot = Number(prices[i].price.toBigInt()) / 1e9;
```

### 2.4 The EMA prices (and why they matter)

**`moving_price` / `SubnetMovingPrice`** (FixedI128 with 32 fractional bits, I96F32: divide by 2^32):
- It is a **slow EMA of `min(spot, 1.0)`**, updated every block once the subnet has started. **Emission shares are computed from it**, not from spot.
- The weight each block = `SubnetMovingAlpha` (0.0003) × b/(b + `EMAPriceHalvingBlocks`), where b = blocks since the start call. The default halving setting is 201,600 and no subnet overrides it.
- So the EMA's **half-life is about 0.34 days for SN64** (b = 4.5M), **1.0 day for SN135** (b = 94k) and **7.1 days for SN141** (b = 9.6k) (`a_14_out`).
- In practice, emissions on new subnets react very slowly to price pumps. SN141's spot is 0.0247 while its EMA is still 0.0015.

**`SubnetFastMovingPrice`** (FixedU128 with 64 fractional bits, U64F64: divide by 2^64; storage returns an `Option`):
- A fast EMA of unclamped spot with a 600-block (2-hour) half-life.
- It exists even before the start call.
- It is used for basket and gamma price bands. It is handy for an "anomaly vs 2h average" indicator.

**`spot / moving_price − 1`** is a good momentum signal for traders. Because emission follows the EMA, a positive value means the subnet's emission share will rise.

---

## 3. Slippage: `simSwapTaoForAlpha` / `simSwapAlphaForTao`

### 3.1 API (runtime source `runtime/src/lib.rs`, checked numerically)

- **`sim_swap_tao_for_alpha(netuid: u16, tao: u64 /*rao*/) -> SimSwapResult`** (buy):
  - `tao_amount` = TAO that actually enters the pool = **input − fee**.
  - `alpha_amount` = alpha received.
  - `tao_fee` = fee in rao.
  - `alpha_fee` = 0. `tao_slippage` = 0.
  - `alpha_slippage` = `floor(input/spot) − alpha_out`. This is the shortfall versus spot, **including the fee**.
- **`sim_swap_alpha_for_tao(netuid: u16, alpha: u64 /*alpha rao*/)`** (sell):
  - `alpha_amount` = alpha that enters the pool = input − fee.
  - `tao_amount` = TAO received.
  - `alpha_fee` = fee in alpha.
  - `tao_slippage` = `input·spot − tao_out`.
- **Result struct field order:** `{tao_amount, alpha_amount, tao_fee, alpha_fee, tao_slippage, alpha_slippage}`, all u64 rao.
- **Fee.** The fee is charged on the **input**: `fee = floor(amount × FeeRate / 65535)`. FeeRate is 33 (0.05035%) on every subnet; there is an explicit storage entry only for SN104, also 33.
- **Edge cases:**
  - Root returns 1:1 with no fee.
  - netuid 999 returns all zeros except `alphaSlippage = 1e9`.
  - An input of 0 returns all zeros.
  - Any failure (for example input > 1000 × reserve, or reserves too low) returns all zeros.
  - **Treat `alpha_amount == 0` / `tao_amount == 0` as "invalid".**

Raw samples on SN120 (#9,768,146):

```
BUY 1 TAO   -> {"taoAmount":999496453,"alphaAmount":23880404377,"taoFee":503547,"alphaFee":0,"taoSlippage":0,"alphaSlippage":12355833}
SELL 23.893α -> {"taoAmount":999482874,"alphaAmount":23880729353,"taoFee":0,"alphaFee":12031145,"taoSlippage":517138,"alphaSlippage":0}
```

### 3.2 Results (sell sizes equal the alpha worth N TAO at spot)

**SN120 (Affine), a mid-size subnet** (tao_in 73,507.8 TAO, alpha_in 1,756,303.7, spot 0.041853682):

| size | buy: alpha out | buy: effective price | buy impact | sell: TAO out | sell: effective price | sell impact |
|---|---|---|---|---|---|---|
| 1 TAO | 23.880404 | 0.041875338 | +0.0517% | 0.999483 | 0.041832038 | −0.0517% |
| 100 TAO | 2,384.830216 | 0.041931706 | +0.1864% | 99.813928 | 0.041775804 | −0.1861% |
| 1,000 TAO | 23,560.375033 | 0.042444146 | +1.4108% | 986.088468 | 0.041271433 | −1.3912% |
| 10,000 TAO | 210,222.953369 | 0.047568545 | +13.6544% | 8,798.604835 | 0.036825401 | −12.0140% |

**Other subnets** (impact for 1 / 100 / 1,000 / 10,000 TAO):

| subnet | tao_in (TAO) | buy impact | sell impact |
|---|---|---|---|
| SN9 | 54,857 | +0.052 / +0.233 / +1.873 / +18.28% | −0.052 / −0.232 / −1.839 / −15.45% |
| SN64 | 178,881 | +0.051 / +0.106 / +0.609 / +5.64% | −0.051 / −0.106 / −0.606 / −5.34% |
| SN141 (1.3 days old) | 407 | +0.296 / +24.63 / +245.80 / +2,457.5% | −0.295 / −19.76 / −71.08 / −96.09% |

**Rule of thumb** (weights about 0.5): buy impact ≈ `tao/tao_in + 0.05%`; sell impact ≈ `−alpha/(alpha_in + alpha)`.

### 3.3 Offline formula, matching the runtime to 6 decimals in every case tested (`a_snapshot_out.txt`)

With q = quote weight and b = 1 − q:
- `buy:  alphaOut = alpha_in · (1 − (tao_in/(tao_in + dy))^(q/b))`, where `dy = tao − floor(tao·feeRate/65535)`.
- `sell: taoOut = tao_in · (1 − (alpha_in/(alpha_in + dx))^(b/q))`, where `dx = alpha − fee`.

The offline result matched the RPC result on SN64, SN9 and SN141 for 1, 100, 1,000 and 10,000 TAO, in both directions, at block #9,768,208. For example, SN64 at 10,000 TAO: buy gives offline 180,888.518714 α vs RPC 180,888.518714 α, and sell gives offline 9,466.056565 TAO vs RPC 9,466.056565 TAO.

**Derived from the same formula:** the TAO needed to push the price up 2% is `tao_in · (1.02^b − 1)`, about 0.995% of `tao_in` (for SN120, about 731 TAO).

### 3.4 Code (from `a_snapshot.mjs`, run and checked)

```js
const RAO = 1e9;
const rao = (big) => Number(big) / RAO;
// pool = { taoIn, alphaIn, wq /*quote weight, float*/, feeRate /*u16, 33*/ }
export function spotPrice(pool) { return ((1 - pool.wq) * pool.taoIn) / (pool.wq * pool.alphaIn); }
export function quoteBuyOffline(pool, tao) {
  const fee = Math.floor(tao * RAO * pool.feeRate / 65535) / RAO;
  const dy = tao - fee;
  const alphaOut = pool.alphaIn * (1 - Math.pow(pool.taoIn / (pool.taoIn + dy), pool.wq / (1 - pool.wq)));
  const spot = spotPrice(pool), effPrice = tao / alphaOut;
  return { taoIn: tao, fee, alphaOut, effPrice, spot, impactPct: (effPrice / spot - 1) * 100 };
}
export function quoteSellOffline(pool, alpha) {
  const fee = Math.floor(alpha * RAO * pool.feeRate / 65535) / RAO;
  const dx = alpha - fee;
  const taoOut = pool.taoIn * (1 - Math.pow(pool.alphaIn / (pool.alphaIn + dx), (1 - pool.wq) / pool.wq));
  const spot = spotPrice(pool), effPrice = taoOut / alpha;
  return { alphaIn: alpha, fee, taoOut, effPrice, spot, impactPct: (effPrice / spot - 1) * 100 };
}
// authoritative (1 RPC each); apiOrAt = api or api.at(hash)
export async function quoteBuy(apiOrAt, netuid, tao) {
  const r = await apiOrAt.call.swapRuntimeApi.simSwapTaoForAlpha(netuid, BigInt(Math.round(tao * RAO)));
  const spot = rao((await apiOrAt.call.swapRuntimeApi.currentAlphaPrice(netuid)).toBigInt());
  const alphaOut = rao(r.alphaAmount.toBigInt());
  if (alphaOut === 0) return null;                       // invalid netuid / failed sim
  const effPrice = tao / alphaOut;
  return { taoIn: tao, taoSwapped: rao(r.taoAmount.toBigInt()), fee: rao(r.taoFee.toBigInt()), alphaOut,
           alphaShortfallVsSpot: rao(r.alphaSlippage.toBigInt()), effPrice, spot, impactPct: (effPrice / spot - 1) * 100 };
}
export async function quoteSell(apiOrAt, netuid, alpha) {
  const r = await apiOrAt.call.swapRuntimeApi.simSwapAlphaForTao(netuid, BigInt(Math.round(alpha * RAO)));
  const spot = rao((await apiOrAt.call.swapRuntimeApi.currentAlphaPrice(netuid)).toBigInt());
  const taoOut = rao(r.taoAmount.toBigInt());
  if (taoOut === 0) return null;
  const effPrice = taoOut / alpha;
  return { alphaIn: alpha, alphaSwapped: rao(r.alphaAmount.toBigInt()), fee: rao(r.alphaFee.toBigInt()), taoOut,
           taoShortfallVsSpot: rao(r.taoSlippage.toBigInt()), effPrice, spot, impactPct: (effPrice / spot - 1) * 100 };
}
// fee rate: FeeRate[netuid] if an entry exists, else default. On live spec 600 there is NO swap.defaultFeeRateStore
// (it exists on main/601); FeeRate's ValueQuery default is 33, so api.query.swap.feeRate(netuid) returns the right value.
```

---

## 4. Flows and emissions

### 4.1 Block emission
- `subnetInfoRuntimeApi.getBlockEmission() -> u64` (TaoBalance, rao) returns **500,000,000 = 0.5 TAO/block** (3,600 TAO/day).
  - It is `calculate_block_emission()`, which halves the base emission each time total issuance crosses another halving threshold. Total issuance (`subtensorModule.totalIssuance`) is 11,853,005 TAO and the next halving is at 15.75M.
  - **Do not use the storage item `subtensorModule.blockEmission`.** It still reads 1,000,000,000, a stale value.
- `balances.totalIssuance` = 11,848,499 TAO. The 4,506 TAO difference is `TotalTaoBurned` (see §6.5).

### 4.2 How emission shares are computed

Source: `coinbase/subnet_emissions.rs::evaluate_emission_gate`. I reproduced every formula below exactly in `a_8_out.txt`.

Eligible subnets are non-root subnets that have a `FirstEmissionBlockNumber`, have `SubtokenEnabled` and allow registration (138 now). For each one:

1. **Stage 1, maturity discount.**
   - Formula: `p_eff = p_ema · (1 − λ · min(U, τ)/τ)`.
   - `p_ema` = SubnetMovingPrice. `U` = unmatured buy mass (`unmatured_u`) + pending initial pool funding (`initial_funding_u`), both in rao. `τ` = `tao_in`. λ = `FlowPriceMaturityLambda` = **1.0**.
   - Check on SN8: raw 0.037067585, U = 1,220.47 TAO, τ = 95,058 → predicted 0.036591663, reported 0.036591663.
   - Check on SN141: raw 0.0015415, U = 305 TAO, τ = 407 → effective price 0.00038565 (a 75% discount).
   - **Meaning: a fresh pump does not buy emission share.** Bought TAO counts as "unmatured" and decays with time constants of 30 days (maturity) and 60 days (decay).
2. **Stage 2, Hill price gate** (`PriceGateEnabled` = true).
   - Formula: `share1 = p_eff/Σp_eff`, then `mult = 1/(1 + (θ/share1)^h)` with h = `EmissionGateExponent` = **3.0**. The result is renormalized.
   - `θ` = `EmissionGateBar` = **0.005740**. It is the stage-1 share of the **48th-ranked** subnet (`EmissionBarRank` = 48, which overrides the quantile setting of 0.75) and is recomputed every 360 blocks.
   - Check on SN2: share1 2.768e-3 → mult 0.10087, matching the reported value.
   - Network-wide, **90 of 138 eligible subnets have a multiplier below 0.5**, and the top 48 receive 96.4% of emissions. Being in the top ~48 by maturity-discounted EMA price is what decides emission.
3. **Stage 3, flow gate** (`FlowGateEnabled` = **false**, so it is inactive).
   - If governance enabled it, each subnet's weight would be multiplied by `g(r) = 1/(1 + exp((r − 48)/T))`, where T = `FlowGateTemperature` = **50 ranks** and r is the rank by `R/√tao_in` (credited flow, §4.6).
   - The chain computes and reports the ranks anyway.
4. Subnets with `SubnetEmissionEnabled = false` get 0, and the rest are renormalized.

Then `TAO emission_i = blockEmission × final_weight_i`. I verified this exactly on chain: Σ `tao_in_emission` = 0.200055 and Σ `SubnetExcessTao` = 0.299945, total 0.4999999 TAO. For SN51: 0.012597 + 0.050500 = 0.063097, and 0.5 × 0.126193 = 0.063097.

### 4.3 `getAllEmissionGateInfo()` / `getEmissionGateInfo(netuid)`

- `get_all_emission_gate_info() -> Vec<EmissionGateInfo>` returns 138 rows (eligible subnets only) in about 60 ms.
- `get_emission_gate_info(netuid: u16) -> Option<…>` returns `None` for root, not-started subnets and netuids that do not exist.
- This is a read-only replay of the live pipeline.
- **All fixed-point fields are u128 raw U64F64 bits: divide by 2^64.**

| field | type | meaning |
|---|---|---|
| netuid | u16 | subnet id |
| raw_price | u128 U64F64 | SubnetMovingPrice (TAO/α) |
| unmatured_u | u128 U64F64 | unmatured liquid buy mass, **rao** (bits / 2^64 / 1e9 = TAO) |
| initial_funding_u | u128 U64F64 | aged registration pool funding still pending, rao |
| effective_price | u128 U64F64 | stage-1 output |
| price_gate_mult | u128 U64F64 | stage-2 multiplier (0..1) |
| flow_rank | u16 | 1-based rank by credited flow / √tao_in (0 = unranked) |
| flow_gate_mult | u128 U64F64 | 1.0 while the flow gate is off |
| final_weight | u128 U64F64 | **final emission share; sums to 1.0** (verified: 0.9999999999999997 at #9,768,208) |

Sample, SN1 (#9,768,150), raw values:

```
{"netuid":1,"rawPrice":"0x…013f453500000000","unmaturedU":"0x…07a8710a45b645246d438bcedb","initialFundingU":0,
 "effectivePrice":"0x…013ebda7eae0c93f","priceGateMult":"0x…58eec6303a5c23a6","flowRank":71,
 "flowGateMult":"0x…010000000000000000","finalWeight":"0x…00943d7b7c11c3f6"}
```

Decoded: raw 0.0048717, unmatured 32.89 TAO, effective 0.0048636, gate multiplier 0.3474, rank 71, flow multiplier 1.0, final 0.002262 (0.23%).

Top of the table (#9,768,208):

| netuid | EMA price | effective | maturity discount | price-gate mult | final share | TAO/day |
|---|---|---|---|---|---|---|
| 51 lium.io | 0.094592 | 0.094282 | 0.9967 | 0.9997 | 12.618% | 454.25 |
| 64 Chutes | 0.053130 | 0.053120 | 0.9998 | 0.9986 | 7.101% | 255.63 |
| 4 Targon | 0.049028 | 0.049028 | 1.0000 | 0.9982 | 6.551% | 235.85 |
| 120 Affine | 0.041852 | 0.041827 | 0.9994 | 0.9971 | 5.583% | 200.98 |
| 8 Vanta | 0.037072 | 0.036597 | 0.9872 | 0.9956 | 4.878% | 175.59 |
| 2 DaniLabs | 0.002897 | 0.002894 | 0.9992 | 0.1009 | 0.039% | 1.41 |
| 141 TensorArx | 0.001554 | 0.000389 | 0.2504 | 2.7e-4 | 0.000% | 0.00 |
| 104 TAOstatus (emission disabled) | 0.003962 | 0.003948 | 0.9966 | 0.2217 | 0 | 0 |

### 4.4 Where TAO and alpha emission go

Source: `coinbase/run_coinbase.rs`.

**Each block, for each subnet:**
- `tao_emission_i` is split into:
  - **`tao_in_i`**: TAO paired with `alpha_in_i` and added to the pool at the current price, which leaves the price unchanged.
  - **`excess_i`**: TAO that buys alpha from the pool (a **chain buy**, which pushes the price up).
- The alpha injection is capped at `root_proportion × alpha_emission`. `root_proportion` = `RootProp` (FixedU128 with 32 fractional bits, U96F32: divide by 2^32). On SN1 it is 0.13464, which matches `alpha_in_emission` of 0.134639 α.
- Older subnets therefore receive mostly chain buys. The alpha bought goes into `SubnetAlphaOut` and is tracked in `SubnetProtocolAlpha` (cumulative protocol-owned alpha).
- **Per-block values:**
  - `SubnetTaoInEmission` (= dynamic `tao_in_emission`)
  - `SubnetExcessTao` (chain buy, rao; **only in storage**)
  - `SubnetAlphaInEmission`, `SubnetAlphaOutEmission`
  - `SubnetCumulativeTaoEmission` (running total of in + excess)
- **Network totals:** about 2,160 TAO/day of chain buys versus about 1,440 TAO/day of liquidity injection.

**Alpha emission:**
- 1 α/block per started subnet (alpha halving is per subnet, based on alpha issuance).
- It is split by `get_subnet_emission_weights(netuid)` (§4.5) as `[burn, recycle, owner, validator, miner]` = 0 / 0 / **18.0% / 41.0% / 41.0%** on all subnets checked.
- Root takes `root_baseline_share` (about 5.3–5.5%) out of the validator slot.
- If Σ EMA prices > 1, root's share is sold for TAO, adding sell pressure on every subnet. Otherwise it is recycled. The code is `root_sell_flag_for_total_price`; Σ EMA is 1.077 now, so **selling is active**.

### 4.5 `getSubnetEmissionWeights(netuid)` / `getSubnetEmissionWeightsV2(netuid)`

- **Signatures:**
  - `get_subnet_emission_weights(netuid: u16) -> Option<{netuid: Compact<u16>, weights: Vec<Compact<u64>>, burn, recycle, owner, validator, miner, root_baseline_share, root_share: Compact<u64>, created_via_lease: bool}>`
  - V2 adds `gamma_shares: Vec<(Compact<u16>, Compact<u64>)>`: the part of emission that buys other subnets' "gamma".
- **Units:** **u64::MAX parts**, so divide by 18446744073709551615.
- **Sample SN1:** owner 0.179995 (equal to the old global `SubnetOwnerCut` 11796/65535), validator 0.410002, miner 0.410002, root_baseline_share = root_share = 0.055202, gamma_shares [] (empty on all subnets checked).
- Returns `None` for a netuid that does not exist.

### 4.6 Credited flow: `getCreditedFlow`, `getAllCreditedFlow`, `getFlowParams`

Source: `coinbase/credited_flow.rs` and `rpc_info/flow_info.rs`. No doc comments exist in metadata for these.

**Definitions:**
- **N** (`FlowNet`, i128 rao): a signed net traded TAO that decays exponentially. Buys add to it, sells subtract. The decay time constant is `FlowDecayRate` = 432,000 blocks (60 days).
- **U**: unmatured mass = withheld (recent buys) + covers (short covers). It decays with both the decay clock and the maturity clock (`FlowMaturityRate` = 216,000 blocks, 30 days). Sells retire withheld mass in LIFO order.
- **R = N − U**: the credited flow. A buy has ΔR = 0 at first and turns into credit as it matures. A sell made soon after a buy cancels against it.

**Calls:**
- **`get_all_credited_flow() -> Vec<(u16 netuid, i128 N_rao, u128 U_bits(U64F64 rao), i128 R_bits(I96F32 rao), u16 rank)>`**
  - 141 rows (non-root), about 60 ms.
  - Sorted by rank (1, 2, …), then unranked rows by descending R, then netuid.
  - Conversions: `N/1e9` TAO, `U/2^64/1e9` TAO, `R/2^32/1e9` TAO.
  - Sample first row: `["141","242054437922","3349801020128144023023198170380","259679567097827333694","1"]` decodes to N 242.05, U 181.59, R 60.46 TAO, rank 1.
- **`get_credited_flow(netuid) -> (Option<u64> FlowStartBlock, bool FlowGateEnabled, i128 N, u128 U_bits, i128 R_bits)`**
  - SN1: `["9750434","false","36876103552","1862340264341214974712235249807","-275228223689333356113"]` decodes to N 36.88, U 100.96, R −64.08 TAO.
  - SN64: N −1,539.93, U 34.12, R −1,574.05.
  - Root and netuid 999 return zeros.
  - The `U` here includes covers, while the gate's `unmatured_u` is withheld only (SN1: 100.96 vs 32.89).
- **`get_flow_params() -> FlowParams`** (struct, field order). Fixed-point values are U64F64 bits: divide by 2^64.

| field | type | live value |
|---|---|---|
| start_block | Option<u64> | 9,750,434 |
| price_gate_enabled | bool | true |
| flow_gate_enabled | bool | false |
| price_maturity_lambda | u128 | 1.0 |
| decay_rate | u64 blocks | 432,000 |
| maturity_rate | u64 blocks | 216,000 |
| bar_rank | u16 | 48 |
| bar_quantile | u128 | 0.75 |
| gate_exponent | u128 | 3.0 |
| temperature | u128 | 50.0 |
| burn_bonus_bps | u64 | 0 |
| flow_lock_bonus_bps | u64 | 0 |
| short_min_hold | u64 | 50,400 |
| cover_cap_bps | u64 | 10,000 |
| pending_cover_bps | u64 | 10,000 |

Credited-flow sample (#9,768,208):

| netuid | rank | R (TAO) | N (TAO) | U (TAO) | tao_in | R/√tao_in |
|---|---|---|---|---|---|---|
| 141 | 1 | 60.5 | 242.0 | 181.5 | 407 | 3.00 |
| 135 | 2 | 28.4 | 102.7 | 74.3 | 1,625 | 0.71 |
| 41 | 3 | 54.7 | 975.2 | 920.5 | 15,584 | 0.44 |
| 64 | 126 | −1,573.2 | −1,539.1 | 34.1 | 178,883 | −3.72 |
| 51 | 134 | −4,052.9 | −3,487.9 | 565.0 | 172,126 | −9.77 |

### 4.7 Old flow storage and cumulative counters (important for time-window metrics)

- **`SubnetEmaTaoFlow`** (`(u64 lastBlock, I64F64)`, OptionQuery) and `SubnetEmaProtocolFlow` are **stale**. Their last update block is 8,466,530, about 181 days ago, because the flow-based share code (`get_shares_flow` / `get_ema_flow`) is no longer called. Do not show them.
- **`SubnetTaoFlow`** (i64 rao, Identity key) is a **cumulative net user TAO flow that is never reset.**
  - It goes up by the TAO paid in on each stake and down by the TAO paid out plus fee on each unstake.
  - In 25 of 29 per-block checks the change equalled Σ`StakeAdded.tao` − Σ`StakeRemoved.tao`. The other 4 blocks had flow from other buy paths that emit no `StakeAdded` event (for example `AddStakeBurn` and basket moves).
  - Root has one too: −1,453,267 TAO at #9,768,208.
  - Use differences between snapshots for net inflow over a window.
- **`subnet_volume`** (dynamic info field 18 / `SubnetVolume`, u128 rao) is cumulative. Each block it also goes up by the protocol chain buy: on SN1 the per-block change equalled `SubnetExcessTao` of 0.000475907 TAO.
  - So 24-hour volume includes chain buys. For SN64 that is about 207 of 4,125 TAO/day.
- `SubnetProtocolFlow` (i64 rao) tracks protocol inflow (emission + chain buys − root sells). Its doc calls it a "per-block accumulator", but SN1 holds 162.7 TAO, far more than one block of flow. It seems to keep growing because the EMA code that used to consume it no longer runs (UNVERIFIED). Do not display it.

### 4.8 Staker yield
`SubnetStakerYieldEma` (u64, OptionQuery) is in **nano-bps per year**: divide by 1e9 for bps and by 1e13 for a fraction. It is the measured yield to alpha stakers: nominator dividends divided by the peak alpha staked, with a 7-day EMA half-life (`StakerYieldHalfLifeBlocks` = 50,400). SN64 = 2,778.75 bps = **27.8% APR in alpha terms**; SN141 = 185%. `lending.marketV2(n).stakerYieldBps` contains the same value as a whole number of bps.

### 4.9 What matters to a trader

1. **`final_weight` → TAO/day.** This is the subnet's income. **`chainBuyTao/day`** (`SubnetExcessTao` × 7200) is a constant protocol bid; on SN64 it is 207 TAO/day, or 0.12% of the pool per day. Compare it with **emitted alpha value per day** (7,200 α × price; SN64 about 377 TAO/day of potential sell overhang).
2. **Spot / EMA premium.** Emission follows the slow EMA, so subnets that have pumped earn more emission only gradually.
3. **Distance to the gate**, `share1/θ`. Below 1 the multiplier falls with the cube (for example share1/θ = 0.5 gives 0.11). Moving into or out of the top 48 is a large event.
4. **Maturity discount.** If it is well below 1, recent buys are not yet counted (common on new subnets).
5. **Net user flow and volume windows**, from `SubnetTaoFlow` and `subnet_volume` differences.
6. **Staker APR** and **root sell active** (Σ EMA > 1).
7. **Credited-flow rank.** It is informational today; it would matter if governance enabled `FlowGateEnabled`.
8. **Liquidity decay.** The pool tax (18%/yr, §5) removes about 0.054% of both reserves per day. Compare it with `taoInjected` per day: a subnet whose daily injection is below `tao_in × 0.00054` is losing depth even with no trading.

---

## 5. Storage scan

The full filtered list of 166 items is in **Appendix A**. All 412 items across subtensorModule, swap, lending, alphaAssets and limitOrders are in `C:/Users/Administrator/AppData/Local/Temp/2/claude/s/480798674204/scratchpad/probe/a_storage_out.txt`.

**Market-relevant items with verified formats** (key `u16` = netuid, Identity hasher unless stated):

| item | value type, how to read it | live sample |
|---|---|---|
| subtensorModule.subnetTAO / subnetAlphaIn / subnetAlphaOut | u64 rao | same as dynamic info |
| subtensorModule.subnetMovingPrice | FixedI128 I96F32: bits/2^32 | SN64 0.05313 |
| subtensorModule.subnetFastMovingPrice | Option<FixedU128> U64F64: bits/2^64 | SN64 0.05250 |
| subtensorModule.subnetMovingAlpha (plain) | I96F32 | 0.0003 |
| subtensorModule.emaPriceHalvingBlocks | u64 (no entries; default 201,600) | n/a |
| subtensorModule.subnetVolume | u128 rao, cumulative | SN64 5.27M TAO |
| subtensorModule.subnetTaoInEmission / subnetExcessTao | u64 rao, last block | SN64 0.006725 / 0.028779 TAO (#9,768,208) |
| subtensorModule.subnetAlphaInEmission / subnetAlphaOutEmission | u64 alpha rao, last block | 0.1285 / 1.0 |
| subtensorModule.subnetCumulativeTaoEmission | u64 rao (in + excess since tracking began) | SN64 1,378.9 TAO |
| subtensorModule.subnetProtocolAlpha | u64 alpha rao, cumulative chain-bought (part of alpha_out) | SN64 679,177 α |
| subtensorModule.totalAlphaStaked | u64 alpha rao (staked by holders) | SN64 2,602,569 α |
| alphaAssets.alphaBurned (Twox64Concat) | u64 alpha rao, burned but **still inside alpha_out** | SN64 279,514 α |
| alphaAssets.totalAlphaIssuance | u64: tracked by this pallet **only since it was introduced, not total supply** | SN1 1.53M vs in + out 6.6M |
| subtensorModule.subnetTaoFlow | i64 rao, cumulative net user flow | SN64 −80,511.1 TAO |
| subtensorModule.subnetEmaTaoFlow | Option<(u64, I64F64)>, **stale** | last block 8,466,530 |
| subtensorModule.flowNet / flowUnmatured / subnetInitialFunding | i128 rao / struct of U64F64 / (u64, (U64F64, U64F64)) | see §4.6 |
| subtensorModule.emissionGateBar (plain) | FixedU128 U64F64 | 0.005740 |
| subtensorModule.subnetEmissionEnabled | bool (default true) | false on 35, 95, 104 |
| subtensorModule.subnetEmissionWeights | Vec<u64> in u64::MAX parts | [0, 0, 0.18, 0.41, 0.41] |
| subtensorModule.rootProp | FixedU128 U96F32: bits/2^32 | SN1 0.13464 |
| subtensorModule.subnetStakerYieldEma | Option<u64> nano-bps | SN64 2,778.75 bps |
| subtensorModule.subnetOwner / subnetOwnerHotkey | AccountId32 | owner coldkey / hotkey |
| subtensorModule.subnetOwnerCutAccrued / pendingOwnerCut | u64 alpha rao | SN64 1,246,872 α accrued; 46.4 α pending |
| subtensorModule.subnetIdentitiesV3 (Blake2_128Concat) | Option<SubnetIdentityV3>, 8 × Bytes | same as dynamic info |
| subtensorModule.tokenSymbol | Bytes | "ش" |
| subtensorModule.subnetState | Option<enum Registered/Started/PendingDissolution/Dissolving> | 139 Started, 3 Registered |
| subtensorModule.networkRegisteredAt / firstEmissionBlockNumber | u64 block / Option<u64> | SN64 4,531,295 / 5,228,683 |
| subtensorModule.subnetLocked / largestLocked | u64 rao | SN120 138.8 TAO |
| subtensorModule.networkLastLockCost / networkMinLockCost | u64 rao | 164.8 / 1.0 TAO |
| subnetRegistrationRuntimeApi.getNetworkRegistrationCost() | u64 rao | 218.86 TAO |
| subnetInfoRuntimeApi.getSubnetToPrune() | Option<u16>; UNVERIFIED that this is "next to deregister if slots are full" | 49 |
| subtensorModule.networkImmunityPeriod / subnetLimit / totalNetworks | u64 / u16 / u16 | 432,000 / 160 / 142 |
| subtensorModule.totalIssuance / blockEmission | u64 rao (blockEmission is **stale**) | 11,853,005 TAO / 1.0 (use the runtime API: 0.5) |
| subtensorModule.totalStake | u64 rao | 7,549,904 TAO |
| subtensorModule.poolLiquidityTaxBps (plain) | u16 bps per year (default 0 = off; maximum 5,000). Each block burns matching fractions of both reserves, so the price is unchanged | **1,800 = 18%/yr** |
| subtensorModule.pendingPoolLiquidityTax | Option<(u64 startBlock, u64 taoBurned, u64 alphaRecycled)>: running total, emitted as `PoolLiquidityTaxed` at the epoch | n/a |
| swap.swapBalancer (Twox64Concat) | {quote: Perquintill} (1e18) | 0.4999996…0.5 |
| swap.feeRate (Twox64Concat) | u16 /65535, ValueQuery default 33 | 33 |
| swap.palSwapInitialized / balancerTaoReservoir / balancerAlphaReservoir | bool / u64 / u64 | all 141 true; reservoirs 0 |
| **subtensorModule.taoUsdPrice** (plain) | Option<{accepted: u64, feed: u64, fedAt: u64}>, **USD × 1e9 per TAO** | see §5.1 |
| subtensorModule.taoUsdPriceOracle | Option<AccountId32> | 5G1tkR8SckuTi6r3EVqAkZQ8X5uhjj9vyVFroLyDdQDrhM24 |

The doc comments on `subnetLimit` and `taoWeight` in metadata are attached to the wrong items; they describe TotalIssuance. Ignore them.

**Pool liquidity tax.** Source: `coinbase/pool_liquidity_tax.rs`, read and matched against live values.
- `poolLiquidityTaxBps` = 1,800, so every non-root pool loses 18% a year of both reserves in matching proportion.
- **Per-block fraction:** `f = 1 − (1 − bps/10,000)^(1/2,628,000)` ≈ 7.55e-8 per block, or about 0.054% per day.
- **TAO side:** the TAO is burned via `recycle_or_burn_tao` (mode is Burn) and subtracted from `TotalStake`.
- **Alpha side:** the alpha is taken out of `SubnetAlphaIn`, added to `SubnetAlphaOut`, then recycled.
- Neither reserve can drop below 1e6 rao.
- The amounts are summed in `PendingPoolLiquidityTax` and announced in `PoolLiquidityTaxed {netuid, start_block, end_block, tao_burned, alpha_burned}` at each epoch.
- **Derived:** f × Σ `tao_in` (1,831,941 TAO) ≈ **0.138 TAO/block**. `taoRemovalRuntimeApi.getTaoBurnedLastBlock` reads 0.1398–0.1406 TAO, so this tax explains most of the per-block TAO burn (not checked event by event).
- **For traders:** liquidity shrinks steadily unless buyers or emission replace it.

### 5.1 TAO/USD price (verified)

- **Write path:** extrinsic `subtensorModule.feedTaoUsdPrice(price: u64)`. Its doc says: "Feeds the TAO/USD price in gamma units (10^9 per US dollar) per TAO, at most once per block. Signed by the oracle…". It emits the event `SubtensorModule.TaoUsdPriceFed(price: u64)` with the same scaling.
- **Read path:** `api.query.subtensorModule.taoUsdPrice()` returns `Option<{accepted, feed, fedAt}>`. At #9,768,143 it was `{"accepted":168046027825,"feed":168046027825,"fedAt":9768135}`, which is **$168.05 per TAO** and sane.
- **24 hours earlier** (archive state at #9,760,966, fed at #9,760,960): accepted $175.40, feed $175.65.
- **How often it updates:** fedAt was observed at 9,768,085, 9,768,110, 9,768,135, 9,768,160 and 9,768,185, so **every 25 blocks (5 min)**.
- **`feed` vs `accepted`:**
  - `feed` is the oracle's latest value.
  - `accepted` is the value the chain uses. It drops to the feed immediately, but rises toward it by at most `TAO_USD_PRICE_MAX_STEP` = 0.0066% per block (about 2% per hour). A feed older than `TAO_USD_PRICE_MAX_AGE` = 300 blocks (1 hour) is rejected when minting gamma.
  - At #9,768,160 the feed was $169.11 while accepted was still $168.05.
  - **Show `feed` as the market price.** Recompute accepted at block `now` as `min(feed, accepted + ceil(accepted·66000/1e9)·(now − fedAt))` if you need it.

```js
const s = (await api.query.subtensorModule.taoUsdPrice()).unwrap();
const usdPerTao = Number(s.feed.toBigInt()) / 1e9;          // 168.05
const usdAccepted = Number(s.accepted.toBigInt()) / 1e9;
const fedAt = s.fedAt.toNumber();
```

---

## 6. Market cap

### 6.1 Where alpha_out sits (verified on 12 subnets, `a_13_out.txt`)

Live migration `reconcile_alpha_accounting_v1` has run (`hasMigrationRun` = true). It sets up the invariant:

`SubnetAlphaOut = TotalAlphaStaked + SubnetProtocolAlpha + PendingServer + PendingValidator + PendingRootAlphaDivs + PendingOwnerCut + PendingGammaEmission + (lending / basket / gamma escrow) + AlphaAssets.AlphaBurned`

- On 10 of 12 subnets the residual is ≤ 0.0002%.
- SN120 has a 17.6% residual and SN3 1.9%. Both have open lending longs (SN120 `long_lift_total` 3,527 TAO), so the residual is probably alpha held in lending custody (UNVERIFIED).
- **`burn_subnet_alpha` does not decrease alpha_out** ("no change to total alpha issuance"). Only recycling does.

So `alpha_out` overstates what holders own. For SN51, alpha_out is 4.86M but 1.38M of it is burned and 0.66M is protocol-owned.

### 6.2 Formulas (recommendation)

| name | formula | use |
|---|---|---|
| `marketCap` (headline, matches btcli) | `price × (alpha_in + alpha_out)` | `bittensor_cli/src/commands/subnets/subnets.py` line 559: `market_cap = (subnet.alpha_in.tao + subnet.alpha_out.tao) * subnet.price.tao` (fetched from github.com/opentensor/btcli main) |
| `outMarketCap` | `price × alpha_out` | rough "not in the pool" value |
| **`circMarketCap` (recommended for trading)** | `price × (alpha_out − SubnetProtocolAlpha − AlphaBurned)` (≈ price × (TotalAlphaStaked + pending)) | value owned by holders |
| `fdv` | `price × 21,000,000` | alpha max supply (same halving schedule as TAO, on alpha issuance) |
| `poolTvlTao` | `tao_in + alpha_in × price` (about 2 × tao_in) | liquidity |
| `exitLiquidityTao` | `tao_in × alpha_out/(alpha_in + alpha_out)` | most TAO that could be obtained by selling all of alpha_out (equal weights, no fee) |

Show USD values as TAO values × `taoUsdPrice.feed/1e9`. btcli's "Emission" column uses `tao_in_emission`, which today **under-reports** emission by about 60%. Use `taoEmission` (§4.4) instead.

### 6.3 Top 10 subnets by tao_in (#9,768,208; TAO/USD $168.75)

| netuid | name | price | tao_in | alpha_in | alpha_out | staked | protocol | burned | MC (in+out)·p | MC out·p | **MC circ·p** | FDV | MC USD | circ USD | emission share | TAO/day | chain-buy TAO/day | staker APR |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 64 | Chutes | 0.052331 | 178,883 | 3,418,315 | 3,561,549 | 2,602,569 | 679,177 | 279,514 | 365,262 | 186,379 | 136,210 | 1,098,949 | $61.6M | $23.0M | 7.10% | 255.6 | 207.2 | 27.8% |
| 51 | lium.io | 0.094399 | 172,126 | 1,823,392 | 4,859,910 | 2,823,452 | 659,261 | 1,376,922 | 630,896 | 458,770 | 266,556 | 1,982,375 | $106.5M | $45.0M | 12.62% | 454.2 | 363.5 | 24.7% |
| 4 | Targon | 0.049005 | 133,159 | 2,717,289 | 4,279,856 | 2,887,712 | 653,895 | 738,019 | 342,892 | 209,732 | 141,522 | 1,029,095 | $57.9M | $23.9M | 6.55% | 235.8 | 190.6 | 26.7% |
| 8 | Vanta | 0.037515 | 95,058 | 2,533,888 | 4,294,342 | 2,837,912 | 533,586 | 922,610 | 256,160 | 161,102 | 106,473 | 787,812 | $43.2M | $18.0M | 4.88% | 175.6 | 140.2 | 31.1% |
| 120 | Affine | 0.041854 | 73,508 | 1,756,297 | 3,247,234 | 1,846,291 | 608,251 | 222,392 | 209,418 | 135,910 | 101,144 | 878,936 | $35.3M | $17.1M | 5.58% | 201.0 | 149.6 | 22.3% |
| 3 | Teutonic | 0.017792 | 64,447 | 3,622,269 | 3,179,773 | 1,885,676 | 653,904 | 581,026 | 121,022 | 56,574 | 34,603 | 373,631 | $20.4M | $5.8M | 2.15% | 77.4 | 60.5 | 30.3% |
| 44 | Score | 0.023251 | 55,218 | 2,374,920 | 4,366,860 | 3,228,123 | 622,758 | 515,709 | 156,750 | 101,532 | 75,062 | 488,261 | $26.5M | $12.7M | 3.07% | 110.6 | 88.4 | 26.3% |
| 9 | iota | 0.024537 | 54,857 | 2,235,655 | 4,622,760 | 2,845,381 | 565,929 | 1,211,215 | 168,287 | 113,430 | 69,824 | 515,285 | $28.4M | $11.8M | 3.27% | 117.8 | 94.7 | 27.0% |
| 56 | Gradients | 0.012968 | 47,047 | 3,627,961 | 3,156,832 | 1,951,244 | 364,259 | 841,047 | 87,985 | 40,938 | 25,307 | 272,328 | $14.8M | $4.3M | 1.58% | 56.9 | 44.6 | 32.0% |
| 53 | engy | 0.027794 | 36,467 | 1,312,081 | 5,463,073 | 4,274,520 | 582,295 | 605,979 | 188,305 | 151,838 | 118,812 | 583,664 | $31.8M | $20.0M | 3.41% | 122.8 | 96.4 | 24.2% |

**All 141 non-root subnets:** Σ MC(in+out) = 5,055,759 TAO, Σ MC out = 3,223,818 TAO, Σ MC circ = 2,171,861 TAO, Σ tao_in = 1,831,941 TAO. Σ spot prices = 1.1254 and Σ EMA prices = 1.0772, so root selling is active.

### 6.4 Lending market (brief): `lendingRuntimeApi.marketV2(netuid)`

- **Shape:** `Option<MarketView>` (returns `None` for netuid 999), about 50 ms per call.
- **Fields** (u64 rao unless noted; doc comments from `pallets/lending/src/views.rs`):

| field | meaning |
|---|---|
| `pool_tao` | = `tao_in` (verified on 12 subnets) |
| `pool_alpha` | = `alpha_in` |
| `spot_price` | FixedU128 U64F64 |
| **`synthetic_outstanding`** | alpha owed by open shorts: **short interest in alpha** |
| `residual_alpha` | minted alpha that was not bought back |
| `short_proceeds_total` | TAO proceeds of open shorts |
| `cap_room` | how much more TAO principal shorts can add |
| `staker_yield_bps` | measured staker APR, bps |
| `base_rate_bps` | short borrow rate |
| `long_lift_total` | TAO lifted by open longs |
| `long_cap_room` | how much more longs can add |
| `long_staker_yield_bps` / `long_base_rate_bps` | long-side yield and rate |
| `in_emission_set` / `is_dissolving` | bool flags |

- `market(netuid)` is the V1 shape without `long_staker_yield_bps`.
- **Live values:**
  - Shorting is enabled (`params()`: coverBps 40,000, maxShortShareBps 1,000 = 10% of pool, maxShortDurationBlocks 2,628,000 = 1 year, APR 18%).
  - Cash longs are off; buy-longs are on (`longParams()`).
  - Of the top 40 subnets by tao_in, 24 have open shorts and 2 have open longs. Short interest is tiny: SN9 has 8,000 α (0.17% of alpha_out), SN4 2,000 α.
- **Useful for a trader:** short interest (`synthetic_outstanding`, `short_proceeds_total`), borrow rate (`base_rate_bps`), and the alpha-staking APR (`staker_yield_bps`).
- Cost: one call per subnet, so poll about every 300 blocks.

### 6.5 `taoRemovalRuntimeApi` (brief)

All values are u64 rao, network-wide (not per subnet):
- `getTotalTaoBurned` = 4,508.79 TAO (counted since an accounting upgrade, not back-filled)
- `getTotalTaoRecycled` = 0
- `getTaoBurnedLastBlock` = 0.1406 TAO (0.1398 at an earlier block). That would be roughly 1,000 TAO/day if constant. Most of it is the 18%/yr pool liquidity tax (derived, §5).
- Check: subtensor `TotalIssuance` − `balances.totalIssuance` = 4,505.988169316 TAO, which equals `TotalTaoBurned` to the rao (#9,768,150).
- `getTaoRecycledLastBlock` = 0
- `getTaoRemovalMode` = 0 (Burn)

Per-subnet burns appear as events (`AddStakeBurn`, `AlphaBurned`, `PoolLiquidityTaxed`) and in `alphaAssets.alphaBurned`.

---

## 7. DynamicSnapshot proposal

### 7.1 Cadence and cost (measured)

- **Full snapshot:** pinned to the finalized head. 23 requests run in parallel (6 runtime-API calls, 12 `entries()` scans, 4 single-value reads and the header), plus one fee-default read. It takes about **0.5 s** (461–520 ms) from this host. In a separate timing test, 7 bulk reads took 67 ms in parallel.
  - **Run it every 5 blocks (1 min)** from a `subscribeFinalizedHeads` callback, skipping a run if the previous one is still going.
- **Live price ticker:** `currentAlphaPriceAll()` alone (about 50 ms) every block if needed.
- **About every 300 blocks:** `lending.marketV2` for the subnets being watched, plus `getSubnetEmissionWeightsV2`.
- **Windows:** store every snapshot (or one every 10 minutes) and compute 1h / 24h / 7d differences.
  - The archive (and, in my test, the public lite node) served state from 7,200 blocks earlier. `takeSnapshot(api, hashFrom24hAgo)` worked on the archive in 482 ms.
  - Blocks before the spec-600 runtime may not have the gate or flow APIs. In that case fall back to `getAllDynamicInfo` only.

### 7.2 Fields per subnet (all floats in TAO or alpha unless stated)

- **Identity:** `netuid`, `name`, `symbol`, `state`, `ownerColdkey`, `ownerHotkey`, `identity{subnetName, githubRepo, subnetContact, subnetUrl, discord, description, logoUrl, additional}`, `registeredAt`, `startedAt` (null = not started), `ageDays`, `emissionEnabled`, `tempo`, `lastStep`, `blocksSinceLastStep`, `nextEpochBlock` (= lastStep + tempo; matched `getNextEpochStartBlock(64)` = 9,768,283).
- **Price:** `price`, `priceUsd`, `emaPrice`, `fastEmaPrice`.
- **Supply:** `taoIn`, `alphaIn`, `alphaOut`, `alphaTotal`, `alphaStaked`, `protocolAlpha`, `alphaBurned`, `alphaCirculating`, `quoteWeight`, `feeRate`, `feePct`.
- **Valuation:** `marketCap`, `marketCapUsd`, `outMarketCap`, `circMarketCap`, `fdv`, `poolTvlTao`, `exitLiquidityTao`. These are null for root, which instead has `rootStakeTao`.
- **Emissions:** `emissionShare`, `taoEmission` (per block), `taoEmissionPerDay`, `taoInjected`, `chainBuyTao`, `chainBuyTaoPerDay`, `alphaEmission`, `alphaInjected`, `emittedAlphaValuePerDay`, `pendingAlphaEmission`, `stakerApr`.
- **Gate:** `gate{rawEmaPrice, effectivePrice, maturityDiscount, priceGateMult, flowRank, unmaturedTao, initialFundingTao}`.
- **Flow:** `flow{creditedFlowTao, decayingNetFlowTao, unmaturedTao, rank}`, `cumNetUserFlowTao`, `cumVolumeTao`.
- **Depth:** `impactPct{buy10, buy100, buy1000, sell10, sell100, sell1000}`.
- **Globals:** `block`, `hash`, `timestamp`, `taoUsd`, `taoUsdAccepted`, `taoUsdFedAt`, `blockEmission`, `dailyEmission`, `totalIssuance`, `subnetCount`, `sumSpotPrices`, `sumEmaPrices`, `rootSellActive`, `emissionGate{priceGateEnabled, flowGateEnabled, maturityLambda, gateBarTheta, gateExponent, barRank, flowDecayRateBlocks, flowMaturityRateBlocks}`.
- **Derived in the UI:**
  - `price/emaPrice − 1` (momentum)
  - `chainBuyTaoPerDay − emittedAlphaValuePerDay` (net protocol pressure; a rough estimate)
  - share1/θ (gate distance)
  - `circMarketCap / taoEmissionPerDay` (days of emission to equal market cap)
  - `exitLiquidityTao / circMarketCap`

### 7.3 Reference implementation (`a_snapshot.mjs`, run on live and archive)

```js
import { ApiPromise, WsProvider } from '@polkadot/api';
export const RAO = 1e9;
const Q32 = 2 ** 32, Q64 = 2 ** 64, PERQUINTILL = 1e18;
export const BLOCKS_PER_DAY = 7200;
export const rao = (big) => Number(big) / RAO;
export const i96f32 = (bits) => Number(bits) / Q32;     // moving_price, rootProp
export const u64f64 = (bits) => Number(bits) / Q64;     // gate info, fast EMA, emissionGateBar, lending spot
export const vecCompactU8ToStr = (v) => Buffer.from(v.toArray().map((c) => c.toNumber())).toString('utf8');
export const bytesToStr = (b) => Buffer.from(b.toU8a(true)).toString('utf8');
const opt = (v) => (v && typeof v.isSome === 'boolean' ? (v.isSome ? v.unwrap() : null) : v);
const mapEntries = async (q) => new Map((await q.entries()).map(([k, v]) => [k.args[0].toNumber(), opt(v)]));
// quoteBuyOffline / quoteSellOffline / quoteBuy / quoteSell: see §3.4

export async function takeSnapshot(api, blockHash) {
  const hash = blockHash ?? (await api.rpc.chain.getFinalizedHead());
  const at = await api.at(hash);
  const S = at.query.subtensorModule;
  const C = at.call.subnetInfoRuntimeApi;
  const [header, now, dyn, prices, gates, credited, blockEmission, flowParams, gateBar, usdOpt, totalIssuance,
    balancer, feeRates, excess, taoFlow, yieldEma, fastPrice, states, emEnabled, firstEm, staked, protocolAlpha, burned] = await Promise.all([
    api.rpc.chain.getHeader(hash), at.query.timestamp.now(),
    C.getAllDynamicInfo(), at.call.swapRuntimeApi.currentAlphaPriceAll(), C.getAllEmissionGateInfo(), C.getAllCreditedFlow(),
    C.getBlockEmission(), C.getFlowParams(), S.emissionGateBar(), S.taoUsdPrice(), S.totalIssuance(),
    mapEntries(at.query.swap.swapBalancer), mapEntries(at.query.swap.feeRate), mapEntries(S.subnetExcessTao), mapEntries(S.subnetTaoFlow),
    mapEntries(S.subnetStakerYieldEma), mapEntries(S.subnetFastMovingPrice), mapEntries(S.subnetState), mapEntries(S.subnetEmissionEnabled),
    mapEntries(S.firstEmissionBlockNumber), mapEntries(S.totalAlphaStaked), mapEntries(S.subnetProtocolAlpha), mapEntries(at.query.alphaAssets.alphaBurned),
  ]);
  const block = header.number.toNumber();
  // effective fee = FeeRate[netuid] override, else global default (DefaultFeeRateStore on newer runtimes, else FeeRate type default 33)
  const defaultFeeRate = at.query.swap.defaultFeeRateStore ? (await at.query.swap.defaultFeeRateStore()).toNumber() : (await at.query.swap.feeRate(65535)).toNumber();
  const usd = opt(usdOpt);
  const taoUsd = usd ? rao(usd.feed.toBigInt()) : null;               // latest oracle feed, USD per TAO
  const taoUsdAccepted = usd ? rao(usd.accepted.toBigInt()) : null;   // smoothed on-chain value (rises <= ~2%/h, falls at once)
  const blockEm = rao(blockEmission.toBigInt());                       // TAO per block (0.5 now); NOT storage blockEmission (stale 1.0)
  const priceMap = new Map(prices.map((p) => [p.netuid.toNumber(), rao(p.price.toBigInt())]));
  const gateMap = new Map(gates.map((g) => [g.netuid.toNumber(), g]));
  const flowMap = new Map(credited.map(([n, N, U, R, rank]) => [n.toNumber(), { N: N.toBigInt(), U: U.toBigInt(), R: R.toBigInt(), rank: rank.toNumber() }]));

  const subnets = [];
  let sumSpot = 0, sumEma = 0;
  for (const o of dyn) {
    if (o.isNone) continue;
    const d = o.unwrap();
    const netuid = d.netuid.toNumber();                // key by this, never by vector index
    const price = priceMap.get(netuid) ?? 0;
    const taoIn = rao(d.taoIn.toBigInt());
    const alphaIn = rao(d.alphaIn.toBigInt());
    const alphaOut = rao(d.alphaOut.toBigInt());
    const wq = balancer.has(netuid) ? Number(balancer.get(netuid).quote.toBigInt()) / PERQUINTILL : 0.5;
    const feeRate = feeRates.get(netuid)?.toNumber() ?? defaultFeeRate;
    const g = gateMap.get(netuid);
    const f = flowMap.get(netuid);
    const taoInjected = rao(d.taoInEmission.toBigInt());
    const chainBuy = excess.has(netuid) ? rao(excess.get(netuid).toBigInt()) : 0;
    const idt = d.subnetIdentity.isSome ? d.subnetIdentity.unwrap() : null;
    const finalWeight = g ? u64f64(g.finalWeight.toBigInt()) : 0;
    const marketCap = price * (alphaIn + alphaOut);
    const alphaStaked = staked.has(netuid) ? rao(staked.get(netuid).toBigInt()) : 0;      // TotalAlphaStaked: alpha held by stakers
    const protAlpha = protocolAlpha.has(netuid) ? rao(protocolAlpha.get(netuid).toBigInt()) : 0; // chain-bought, protocol-owned (inside alpha_out)
    const alphaBurned = burned.has(netuid) ? rao(burned.get(netuid).toBigInt()) : 0;      // burned alpha, STILL counted inside alpha_out
    const alphaCirc = Math.max(0, alphaOut - protAlpha - alphaBurned);                      // = staked + pending emissions + escrow
    const pool = { taoIn, alphaIn, wq, feeRate };
    const isRoot = netuid === 0;
    const row = {
      netuid,
      name: vecCompactU8ToStr(d.subnetName),
      symbol: vecCompactU8ToStr(d.tokenSymbol),
      state: states.get(netuid)?.toString() ?? null,          // Registered | Started | PendingDissolution | Dissolving
      ownerColdkey: d.ownerColdkey.toString(),
      ownerHotkey: d.ownerHotkey.toString(),
      identity: idt ? Object.fromEntries([...idt.entries()].map(([k, v]) => [k, bytesToStr(v)])) : null,
      registeredAt: Number(d.networkRegisteredAt.toBigInt()),
      startedAt: firstEm.get(netuid) ? Number(firstEm.get(netuid).toBigInt()) : null, // null => start_call not done, no emissions
      ageDays: (block - Number(d.networkRegisteredAt.toBigInt())) / BLOCKS_PER_DAY,
      emissionEnabled: emEnabled.has(netuid) ? emEnabled.get(netuid).isTrue : true,
      tempo: d.tempo.toNumber(),
      lastStep: Number(d.lastStep.toBigInt()),
      blocksSinceLastStep: Number(d.blocksSinceLastStep.toBigInt()),
      nextEpochBlock: isRoot ? null : Number(d.lastStep.toBigInt()) + d.tempo.toNumber(), // matches getNextEpochStartBlock in normal cadence
      // ---- price ----
      price,                                                   // TAO per alpha (spot)
      priceUsd: taoUsd != null ? price * taoUsd : null,
      emaPrice: i96f32(d.movingPrice.bits.toBigInt()),         // slow EMA (clamped <= 1.0), drives emission
      fastEmaPrice: fastPrice.get(netuid) ? u64f64(fastPrice.get(netuid).bits.toBigInt()) : null,
      // ---- reserves / supply ----
      taoIn, alphaIn, alphaOut, alphaTotal: alphaIn + alphaOut, alphaStaked, protocolAlpha: protAlpha, alphaBurned, alphaCirculating: alphaCirc,
      quoteWeight: wq, feeRate, feePct: feeRate / 65535 * 100,
      // ---- valuation (null for root: netuid 0 is a 1:1 stake ledger, not a pool) ----
      marketCap: isRoot ? null : marketCap,                    // TAO, btcli convention price*(alpha_in+alpha_out)
      marketCapUsd: isRoot || taoUsd == null ? null : marketCap * taoUsd,
      outMarketCap: isRoot ? null : price * alphaOut,          // TAO, alpha outside the pool (incl. protocol-owned + burned)
      circMarketCap: isRoot ? null : price * alphaCirc,        // TAO, holder-owned alpha only (recommended for trading)
      fdv: isRoot ? null : price * 21_000_000,                 // TAO, alpha max supply 21M
      poolTvlTao: isRoot ? null : taoIn + alphaIn * price,
      exitLiquidityTao: isRoot || alphaIn + alphaOut === 0 ? null : taoIn * alphaOut / (alphaIn + alphaOut), // max TAO from dumping all alpha_out
      rootStakeTao: isRoot ? taoIn : undefined,                // total TAO staked on root
      // ---- emissions (per block unless noted) ----
      emissionShare: finalWeight,                              // fraction of block TAO emission
      taoEmission: taoInjected + chainBuy,                     // = blockEmission * emissionShare
      taoEmissionPerDay: (taoInjected + chainBuy) * BLOCKS_PER_DAY,
      taoInjected,                                             // tao_in_emission: added to pool as liquidity (price-neutral)
      chainBuyTao: chainBuy,                                   // SubnetExcessTao: TAO swapped into alpha by protocol (buy pressure)
      chainBuyTaoPerDay: chainBuy * BLOCKS_PER_DAY,
      alphaEmission: rao(d.alphaOutEmission.toBigInt()),       // alpha minted to owner/validators/miners per block
      alphaInjected: rao(d.alphaInEmission.toBigInt()),        // alpha added to pool per block
      emittedAlphaValuePerDay: rao(d.alphaOutEmission.toBigInt()) * BLOCKS_PER_DAY * price, // TAO value of daily alpha emission (potential sell flow)
      pendingAlphaEmission: rao(d.pendingAlphaEmission.toBigInt()),                         // accrued validator+miner alpha, paid at next epoch
      stakerApr: yieldEma.get(netuid) ? Number(yieldEma.get(netuid).toBigInt()) / 1e9 / 1e4 : null, // measured alpha-staker yield, fraction/yr
      // ---- emission-gate diagnostics ----
      gate: g ? {
        rawEmaPrice: u64f64(g.rawPrice.toBigInt()),
        effectivePrice: u64f64(g.effectivePrice.toBigInt()),
        maturityDiscount: u64f64(g.rawPrice.toBigInt()) > 0 ? u64f64(g.effectivePrice.toBigInt()) / u64f64(g.rawPrice.toBigInt()) : null,
        priceGateMult: u64f64(g.priceGateMult.toBigInt()),
        flowRank: g.flowRank.toNumber(),
        unmaturedTao: u64f64(g.unmaturedU.toBigInt()) / RAO,
        initialFundingTao: u64f64(g.initialFundingU.toBigInt()) / RAO,
      } : null,                                                // null => not emission-eligible (root / not started)
      // ---- flows ----
      flow: f ? {
        creditedFlowTao: i96f32(f.R) / RAO,                    // R = N - U (I96F32 bits)
        decayingNetFlowTao: Number(f.N) / RAO,                 // N, decays with tau = flowDecayRate blocks
        unmaturedTao: u64f64(f.U) / RAO,                       // U (U64F64 bits)
        rank: f.rank,
      } : null,
      cumNetUserFlowTao: taoFlow.has(netuid) ? Number(taoFlow.get(netuid).toBigInt()) / RAO : 0, // SubnetTaoFlow, never reset -> diff snapshots
      cumVolumeTao: rao(d.subnetVolume.toBigInt()),           // all swaps incl. protocol chain buys -> diff snapshots
      // ---- liquidity depth (offline balancer math) ----
      impactPct: isRoot ? null : {
        buy10: quoteBuyOffline(pool, 10).impactPct, buy100: quoteBuyOffline(pool, 100).impactPct, buy1000: quoteBuyOffline(pool, 1000).impactPct,
        sell10: quoteSellOffline(pool, 10 / price).impactPct, sell100: quoteSellOffline(pool, 100 / price).impactPct, sell1000: quoteSellOffline(pool, 1000 / price).impactPct,
      },
    };
    if (!isRoot) { sumSpot += price; }
    if (g) sumEma += row.gate.rawEmaPrice;
    subnets.push(row);
  }
  return {
    block, hash: hash.toHex(), timestamp: Number(now.toBigInt()),
    taoUsd, taoUsdAccepted, taoUsdFedAt: usd ? Number(usd.fedAt.toBigInt()) : null,
    blockEmission: blockEm, dailyEmission: blockEm * BLOCKS_PER_DAY,
    totalIssuance: rao(totalIssuance.toBigInt()),
    subnetCount: subnets.length,
    sumSpotPrices: sumSpot, sumEmaPrices: sumEma, rootSellActive: sumEma > 1,
    emissionGate: {
      priceGateEnabled: flowParams.priceGateEnabled.isTrue, flowGateEnabled: flowParams.flowGateEnabled.isTrue,
      maturityLambda: u64f64(flowParams.priceMaturityLambda.toBigInt()), gateBarTheta: u64f64(gateBar.bits.toBigInt()),
      gateExponent: u64f64(flowParams.gateExponent.toBigInt()), barRank: flowParams.barRank.toNumber(),
      flowDecayRateBlocks: Number(flowParams.decayRate.toBigInt()), flowMaturityRateBlocks: Number(flowParams.maturityRate.toBigInt()),
    },
    subnets,
  };
}

// Window deltas between two snapshots of the same netuid (e.g. now vs 24h ago from archive or your DB)
export function diffSnapshots(now, past) {
  const p = new Map(past.subnets.map((s) => [s.netuid, s]));
  return now.subnets.map((s) => {
    const o = p.get(s.netuid);
    if (!o || o.registeredAt !== s.registeredAt) return { netuid: s.netuid, newOrReRegistered: true };
    return {
      netuid: s.netuid,
      blocks: now.block - past.block,
      priceChangePct: o.price > 0 ? (s.price / o.price - 1) * 100 : null,
      volumeTao: s.cumVolumeTao - o.cumVolumeTao,             // includes protocol chain buys
      netUserFlowTao: s.cumNetUserFlowTao - o.cumNetUserFlowTao, // stakes in - unstakes out
      taoInChange: s.taoIn - o.taoIn,
      marketCapChangePct: o.marketCap > 0 ? (s.marketCap / o.marketCap - 1) * 100 : null,
    };
  });
}
```

The `registeredAt` check in `diffSnapshots` handles a netuid that was dissolved and registered again: it is a different token.

**Checks from running it** (`a_snapshot_out.txt`, #9,768,208):
- Σ emissionShare = 0.9999999999999997.
- Σ taoEmission/block = 0.499999914 (blockEmission 0.5).
- The offline quotes equalled the RPC quotes for SN64, SN9 and SN141 at every size.
- The full snapshot for all 142 subnets is in `a_snapshot_sample.json` (389 KB). The SN64 row has:
  - price: `price 0.052330886`, `priceUsd 8.83`, `emaPrice 0.0531298`, `fastEmaPrice 0.0525024`
  - valuation: `marketCap 365,262`, `circMarketCap 136,210`, `exitLiquidityTao 91,277`
  - emissions: `emissionShare 0.0710083`, `taoEmissionPerDay 255.63`, `chainBuyTaoPerDay 207.21`, `emittedAlphaValuePerDay 376.78`, `stakerApr 0.27788`
  - gate and flow: `gate.maturityDiscount 0.99982`, `gate.priceGateMult 0.99856`, `flow.creditedFlowTao −1,573.21`, `flow.rank 126`
  - counters and depth: `cumNetUserFlowTao −80,511.12`, `impactPct.buy1000 0.6094`, `impactPct.sell1000 −0.6057`

### 7.4 24-hour deltas via archive (`a_11_diff.mjs`, #9,768,192 vs #9,760,992)

TAO/USD moved from 175.62 to 168.75.

| list | entries (netuid name: 24h change, volume TAO, net user flow TAO) |
|---|---|
| Gainers | 134 Chain Insights +88.9% (vol 826.8, flow +66.7); 16 bitads +18.4%; 23 Trishool +9.0% (flow +284) |
| Losers | 137 Prexon AI −17.3%; 35 TTedu −15.0% (flow −111.5); 80 OpenRoboto −6.5% |
| By volume | 3 Teutonic 12,943.9 TAO (+6.15%, flow +1,835.7); 50 Synth 7,050.3; 53 engy 6,352.2 |
| Net inflow | 3 Teutonic +1,835.7; 8 Vanta +772.3; 28 SayGM +700.1 |
| Net outflow | 64 Chutes −2,383.1 (24h volume 4,124.8, of which about 207 is chain buys); 9 iota −667.2; 51 lium.io −651.9 |

---

## 8. Gotchas
See the caveats list in the structured answer. The main ones:
- `toNumber()` throws above 2^53.
- `toJSON()` returns hex for big values.
- `emission` and `pending_root_emission` are always 0.
- The storage item `blockEmission` is stale.
- `tao_in_emission` leaves out chain buys.
- `currentAlphaPrice` returns 1.0 for a netuid that does not exist.
- Key rows by `netuid`, not by vector index.
- `alpha_out` includes burned and protocol-owned alpha.
- `SubnetEmaTaoFlow` is stale.
- `subnet_volume` includes chain buys.
- The live chain has no `swap.defaultFeeRateStore`.
- The doc comments on `subnetLimit` and `taoWeight` are misplaced.
- `alphaAssets.totalAlphaIssuance` is not the total supply.
- The 18%/yr pool liquidity tax burns both reserves every block, so `tao_in` falls slowly even with no trades. Do not read that as selling.

---

## Appendix A: storage items related to the requested keywords (subtensorModule, swap, alphaAssets)

Generated from live metadata by `a_5_storage.mjs`. Keys are listed in order (u16 = netuid). Values are polkadot.js type strings; "(Option)" marks OptionQuery. Docs are cut to 140 characters.

| item | key(s) | value | first doc line (truncated) |
|---|---|---|---|
| subtensorModule.dissolveNetworkScheduleDuration | — | u32 | Duration of dissolve network schedule before execution |
| subtensorModule.taoWeight | — | u64 | The Subtensor [`TotalIssuance`] represents the total issuance of tokens on the Bittensor network. It is comprised of three parts: * The t... |
| subtensorModule.owner | AccountId32 | AccountId32 | MAP ( hot ) --> cold / Returns the controlling coldkey for a hotkey |
| subtensorModule.alphaDividendsPerSubnet | u16, AccountId32 | u64 | DMAP ( netuid, hotkey ) --> u64 / Last alpha dividend this hotkey got on tempo. |
| subtensorModule.rootAlphaDividendsPerSubnet | u16, AccountId32 | u64 | DMAP ( netuid, hotkey ) --> u64 / Last root alpha dividend this hotkey got on tempo. |
| subtensorModule.blockEmission | — | u64 | ITEM ( global_block_emission ) |
| subtensorModule.lastHotkeyEmissionOnNetuid | AccountId32, u16 | u64 | DMap ( hot, netuid ) --> emission / last hotkey emission on network. |
| subtensorModule.subnetLimit | — | u16 | The Subtensor [`TotalIssuance`] tracks cumulative TAO ever issued for the emission schedule (the 21M hard cap). Under [`TaoRemovalMode::B... |
| subtensorModule.totalIssuance | — | u64 | ITEM ( total_issuance ) |
| subtensorModule.totalTaoBurned | — | u64 | Cumulative TAO destroyed under burn mode since the accounting upgrade (Balances issuance down; [`TotalIssuance`] unchanged). Starts at 0;... |
| subtensorModule.totalTaoRecycled | — | u64 | Cumulative TAO recycled under recycle mode since the accounting upgrade (both Balances issuance and [`TotalIssuance`] down). Starts at 0;... |
| subtensorModule.taoBurnedLastBlock | — | u64 | Finalized TAO burned during the previous block (readable rate). |
| subtensorModule.taoRecycledLastBlock | — | u64 | Finalized TAO recycled during the previous block (readable rate). |
| subtensorModule.taoBurnedThisBlock | — | u64 | TAO burned so far in the current block; rolled into [`TaoBurnedLastBlock`] at `on_initialize`. |
| subtensorModule.taoRecycledThisBlock | — | u64 | TAO recycled so far in the current block; rolled into [`TaoRecycledLastBlock`] at `on_initialize`. |
| subtensorModule.issuanceAccountingGap | — | i128 | Frozen at `migrate_tao_removal_accounting`: `Subtensor TotalIssuance − Balances::total_issuance` at that moment (signed so a pre-existing... |
| subtensorModule.totalStake | — | u64 | ITEM ( total_stake ) |
| subtensorModule.subnetMovingAlpha | — | {"bits":"i128"} | ITEM ( moving_alpha ) -- subnet moving alpha. |
| subtensorModule.subnetMovingPrice | u16 | {"bits":"i128"} | MAP ( netuid ) --> moving_price / The subnet moving price. |
| subtensorModule.subnetFastMovingPrice | u16 | {"bits":"u128"} (Option) | MAP ( netuid ) --> fast moving price / A fast EMA of the subnet's spot price (TAO per alpha, unclamped) with a [`BASKET_FAST_EMA_HALF_LIF... |
| subtensorModule.subnetVolume | u16 | u128 | MAP ( netuid ) --> total_volume / The total amount of TAO bought and sold since the start of the network. |
| subtensorModule.subnetTAO | u16 | u64 | MAP ( netuid ) --> tao_in_subnet / Returns the amount of TAO in the subnet. |
| subtensorModule.subnetAlphaInEmission | u16 | u64 | MAP ( netuid ) --> alpha_in_emission / Returns the amount of alph in emission into the pool per block. |
| subtensorModule.subnetEmissionEnabled | u16 | bool | MAP ( netuid ) --> subnet_emission_enabled When false, subnet pool-side emission is disabled for this subnet: `alpha_in`, `tao_in`, and `... |
| subtensorModule.subnetAlphaOutEmission | u16 | u64 | MAP ( netuid ) --> alpha_out_emission / Returns the amount of alpha out emission into the network per block. |
| subtensorModule.subnetTaoInEmission | u16 | u64 | MAP ( netuid ) --> tao_in_emission / Returns the amount of tao emitted into this subent on the last block. |
| subtensorModule.subnetExcessTao | u16 | u64 | MAP ( netuid ) --> excess_tao / Returns the excess TAO swapped (chain buys) into this subnet on the last block. |
| subtensorModule.subnetCumulativeTaoEmission | u16 | u64 | MAP ( netuid ) --> cumulative pool-side TAO emission / Running sum of each block's `SubnetTaoInEmission + SubnetExcessTao` (inflation TAO... |
| subtensorModule.subnetBasketLiveAlpha | u16 | u64 | MAP ( netuid ) --> sum of all funds' live escrow alpha on that subnet. Kept in sync on every holding change. |
| subtensorModule.basketLiveAlpha | AccountId32, u16 | u64 | MAP ( validator_hotkey, netuid ) --> this fund's tracked live alpha (escrow + pending). Mutated only in lockstep with [`SubnetBasketLiveA... |
| subtensorModule.subnetRootSellTao | u16 | u64 | MAP ( netuid ) --> root_sell_tao / Returns the TAO received from root dividend sells on this subnet on the last block. |
| subtensorModule.subnetAlphaIn | u16 | u64 | MAP ( netuid ) --> alpha_supply_in_pool / Returns the amount of alpha in the pool. |
| subtensorModule.subnetAlphaOut | u16 | u64 | MAP ( netuid ) --> alpha_supply_in_subnet / Returns the amount of alpha in the subnet. |
| subtensorModule.subnetProtocolAlpha | u16 | u64 | MAP ( netuid ) --> protocol_alpha / Returns the protocol-owned alpha cached for the subnet. |
| subtensorModule.coldkeySwapDestinationReservations | AccountId32 | AccountId32 (Option) | Destination account reserved by an in-flight coldkey-swap announcement. Announce takes the destination in cleartext so it can be validate... |
| subtensorModule.coldkeySwapReservedDestination | AccountId32 | AccountId32 (Option) | Reverse index of [`ColdkeySwapDestinationReservations`]: announcer → reserved destination, so reannounce / clear / execute can free the p... |
| subtensorModule.totalHotkeyAlpha | AccountId32, u16 | u64 | DMAP ( hot, netuid ) --> alpha / Returns the total amount of alpha a hotkey owns. |
| subtensorModule.totalAlphaStaked | u16 | u64 | MAP ( netuid ) --> alpha / Returns the total alpha staked across all hotkeys on a subnet. |
| subtensorModule.totalHotkeyAlphaLastEpoch | AccountId32, u16 | u64 | DMAP ( hot, netuid ) --> alpha / Returns the total amount of alpha a hotkey owned in the last epoch. |
| subtensorModule.alphaV2 | AccountId32, AccountId32, u16 | {"mantissa":"u128","exponent":"i64"} | NMAP ( hot, cold, netuid ) --> alpha / Returns the alpha shares for a hotkey, coldkey, netuid triplet, stores SafeFloat. |
| subtensorModule.lock | AccountId32, u16, AccountId32 | {"lockedMass":"u64","conviction":"{\"bits\":\"u128\"}","lastUpdate":"u64"} (Option) | DMAP ( coldkey, netuid, hotkey ) --> LockState / Exponential lock per coldkey per subnet. |
| subtensorModule.lockingColdkeys | u16, AccountId32, AccountId32 | Null (Option) | NMAP ( netuid, hotkey, coldkey ) --> () / Reverse index for non-zero locks targeting this hotkey on this subnet. |
| subtensorModule.hotkeyLock | u16, AccountId32 | {"lockedMass":"u64","conviction":"{\"bits\":\"u128\"}","lastUpdate":"u64"} (Option) | DMAP ( netuid, hotkey ) --> LockState / Total lock per hotkey per subnet. |
| subtensorModule.decayingHotkeyLock | u16, AccountId32 | {"lockedMass":"u64","conviction":"{\"bits\":\"u128\"}","lastUpdate":"u64"} (Option) | DMAP ( netuid, hotkey ) --> LockState / Total decaying lock per hotkey per subnet. |
| subtensorModule.decayingLock | AccountId32, u16 | bool (Option) | DMAP ( coldkey, netuid ) --> false / When present and false, this coldkey's lock is perpetual. Missing entries mean the lock decays by de... |
| subtensorModule.ownerCutAutoLockEnabled | u16 | bool | MAP ( netuid ) --> bool / Whether subnet owner cut should be auto-locked. Missing entries default to false, so auto-locking is disabled u... |
| subtensorModule.maturityRate | — | u64 | ITEM( maturity_rate ) / Decay timescale in blocks for lock conviction. |
| subtensorModule.unlockRate | — | u64 | ITEM( unlock_rate ) / Decay timescale in blocks for locked mass. |
| subtensorModule.tokenSymbol | u16 | Bytes | MAP ( netuid ) --> token_symbol / Returns the token symbol for a subnet. |
| subtensorModule.subnetTaoFlow | u16 | i64 | MAP ( netuid ) --> subnet_tao_flow / Returns the TAO inflow-outflow balance. |
| subtensorModule.subnetEmaTaoFlow | u16 | (u64,SubstrateFixedFixedI128) (Option) | MAP ( netuid ) --> subnet_ema_tao_flow / Returns the EMA of TAO inflow-outflow balance. |
| subtensorModule.netTaoFlowEnabled | — | bool |  |
| subtensorModule.subnetProtocolFlow | u16 | i64 | MAP ( netuid ) --> subnet_protocol_flow / Per-block accumulator for protocol cost (emission + chain buys - root sells). |
| subtensorModule.subnetEmaProtocolFlow | u16 | (u64,SubstrateFixedFixedI128) (Option) | MAP ( netuid ) --> subnet_ema_protocol_flow / EMA of protocol cost flow, same smoothing as SubnetEmaTaoFlow. |
| subtensorModule.taoFlowCutoff | — | {"bits":"i128"} | ITEM --> TAO Flow Cutoff |
| subtensorModule.flowNormExponent | — | {"bits":"u128"} | ITEM --> Flow Normalization Exponent (p) |
| subtensorModule.emissionBarQuantile | — | {"bits":"u128"} | ITEM --> Emission Bar Quantile (q) |
| subtensorModule.emissionBarRank | — | u16 | ITEM --> Emission Bar Rank (N). When non-zero, overrides the quantile. |
| subtensorModule.emissionGateExponent | — | {"bits":"u128"} | ITEM --> Emission Gate Exponent (h) |
| subtensorModule.emissionGateBar | — | {"bits":"u128"} | ITEM --> Emission gate bar (theta): the q-mass demand-share threshold the Hill gate is centered on. Recomputed on a fixed block cadence f... |
| subtensorModule.flowStartBlock | — | u64 (Option) | First block of forward-only flow accounting. |
| subtensorModule.flowGateEnabled | — | bool | Root-controlled cutover. Collection is independent of this flag. |
| subtensorModule.flowDecayRate | — | u64 | Credited flow forgetting time constant, in blocks. |
| subtensorModule.flowDecayCheckpoint | — | (u64,{"bits":"u128"}) | Block and cumulative elapsed time in decay periods at the last rate change. |
| subtensorModule.flowMaturityCheckpoint | — | (u64,{"bits":"u128"}) | Block and integrated maturity periods at the last rate change. |
| subtensorModule.flowGateTemperature | — | {"bits":"u128"} | Temperature of the credited-flow sigmoid, in ranks. |
| subtensorModule.priceGateEnabled | — | bool | Stage 2 of the emission gate pipeline: when true, applies the 508 Hill price gate. |
| subtensorModule.flowPriceMaturityLambda | — | {"bits":"u128"} | Maturity discount strength on EMA prices in `get_shares_price_ema` (0 = dormant). |
| subtensorModule.subnetInitialFunding | u16 | (u64,({"bits":"u128"},{"bits":"u128"})) (Option) | Price-only pending initial pool funding recorded at subnet registration: `(amount_rao, (decay_clock, maturity_clock))`. Never enters Cred... |
| subtensorModule.flowMaturityRate | — | u64 | Liquid purchase maturity period in blocks. |
| subtensorModule.flowCoverCapBps | — | u64 | Scale of the surviving opening debit eligible for cover. |
| subtensorModule.flowShortMinHold | — | u64 | Minimum interest duration in blocks on voluntary short close. |
| subtensorModule.flowPendingCoverBps | — | u64 | Weight of pending short covers against open interest. |
| subtensorModule.flowBurnBonusBps | — | u64 | Bonus for gamma, registration burns, alpha burns and recycling in basis points. |
| subtensorModule.flowLockBonusBps | — | u64 | Bonus in basis points for TAO atomically bought and locked via `add_stake_and_lock`. |
| subtensorModule.flowNetLast | u16 | {"bits":"u128"} | Cumulative decay periods when the signed net was last written. |
| subtensorModule.flowNet | u16 | i128 | Signed decaying net traded RAO at the last update. |
| subtensorModule.flowUnmatured | u16 | {"last":"({\"bits\":\"u128\"},{\"bits\":\"u128\"})","withheld":"{\"bits\":\"u... | Aggregate unmatured RAO, projected lazily. |
| subtensorModule.flowEmaSmoothingFactor | — | u64 | ITEM --> Flow EMA smoothing factor (flow alpha), u64 normalized |
| subtensorModule.maxRegistrationsPerBlock | u16 | u16 | ITEM( global_max_registrations_per_block ) |
| subtensorModule.totalNetworks | — | u16 | ITEM( total_number_of_existing_networks ) |
| subtensorModule.networkMinLockCost | — | u64 | ITEM( min_network_lock_cost ) |
| subtensorModule.networkLastLockCost | — | u64 | ITEM( last_network_lock_cost ) |
| subtensorModule.networkLockReductionInterval | — | u64 | ITEM( network_lock_reduction_interval ) |
| subtensorModule.subnetOwnerCut | — | u16 | ITEM( subnet_owner_cut ) Deprecated: superseded by the owner slot of [`SubnetEmissionWeights`]. Kept as the seed for `migrate_seed_subnet... |
| subtensorModule.ownerCutEnabled | u16 | bool | MAP ( netuid ) --> owner_cut_enabled Deprecated: an owner slot of zero in [`SubnetEmissionWeights`] now means "disabled". Kept only as th... |
| subtensorModule.subnetEmissionWeights | u16 | Vec<u64> | MAP ( netuid ) --> `[burn, recycle, owner, validator, miner]` in `u64::MAX` parts, summing to one less the subnet's gamma shares. See `su... |
| subtensorModule.lastRateLimitedBlock | {"_enum":{"SetSNOwnerHotkey":"u16","OwnerHyperparamUpdate":"(u16,PalletSubtensorUtilsRateLimitingHyperparameter)","NetworkLastRegistered":"Null","LastTxBlock":"AccountId32","LastTxBlockChildKeyTake":"AccountId32","LastTxBlockDelegateTake":"AccountId32","AddStakeBurn":"u16"}} | u64 | MAP ( RateLimitKey ) --> Block number in which the last rate limited operation occured |
| subtensorModule.subnetLocked | u16 | u64 | MAP ( netuid ) --> total_subnet_locked |
| subtensorModule.largestLocked | u16 | u64 | MAP ( netuid ) --> largest_locked |
| subtensorModule.lastEpochBlock | u16 | u64 | MAP ( netuid ) --> last epoch attempt block (consumed slot). Drives normal-cadence scheduling and the admin freeze window. Advances on ev... |
| subtensorModule.firstEmissionBlockNumber | u16 | u64 (Option) | MAP ( netuid ) --> block number of first emission |
| subtensorModule.networksAdded | u16 | bool | MAP ( netuid ) --> network_is_added |
| subtensorModule.subnetState | u16 | {"_enum":["Registered","Started","PendingDissolution","Dissolving"]} (Option) | MAP (netuid) --> user-visible subnet lifecycle state. Absence means that the netuid is neither an existing subnet nor one whose deferred ... |
| subtensorModule.lastPowRegistrationBlock | AccountId32 | u64 (Option) | Last accepted PoW challenge block per hotkey. Keeping one watermark prevents recent proof replay without an ever-growing used-seal list. |
| subtensorModule.networkRegisteredAt | u16 | u64 | MAP ( netuid ) --> block_created |
| subtensorModule.registeredSubnetCounter | u16 | u64 | MAP ( netuid ) --> registered_subnet_counter Monotonic counter incremented on every successful `do_register_network` for a given netuid. ... |
| subtensorModule.pendingServerEmission | u16 | u64 | MAP ( netuid ) --> pending_server_emission |
| subtensorModule.pendingValidatorEmission | u16 | u64 | MAP ( netuid ) --> pending_validator_emission |
| subtensorModule.pendingRootAlphaDivs | u16 | u64 | MAP ( netuid ) --> pending_root_alpha_emission |
| subtensorModule.pendingOwnerCut | u16 | u64 | MAP ( netuid ) --> pending_owner_cut |
| subtensorModule.subnetOwnerCutAccrued | u16 | u64 | MAP ( netuid ) --> cumulative alpha accrued to the owner slot since the subnet was registered (seeded at migration from the legacy global... |
| subtensorModule.minerBurned | u16 | {"bits":"u128"} | MAP ( netuid ) --> miner_burned / Proportion (0..1) of this tempo's miner (incentive) emission that was withheld from miners during emiss... |
| subtensorModule.minerBurnedAutoBurn | u16 | u64 | Parts of `u64::MAX` last moved from the miner slot into the burn slot by the historical `sync_emission_weights_from_miner_withheld` helpe... |
| subtensorModule.minerBurnedAutoRecycle | u16 | u64 | Parts of `u64::MAX` last moved from the miner slot into the recycle slot by the historical `sync_emission_weights_from_miner_withheld` he... |
| subtensorModule.blocksSinceLastStep | u16 | u64 | MAP ( netuid ) --> blocks_since_last_step, capped at the subnet's `tempo + 1` |
| subtensorModule.lastMechansimStepBlock | u16 | u64 | MAP ( netuid ) --> last_mechanism_step_block |
| subtensorModule.lastYumaStepBlock | u16 | u64 (Option) | Last epoch that actually updated bonds. Frozen while Null consensus runs. |
| subtensorModule.subnetOwner | u16 | AccountId32 | MAP ( netuid ) --> subnet_owner |
| subtensorModule.subnetOwnerHotkey | u16 | AccountId32 | MAP ( netuid ) --> subnet_owner_hotkey |
| subtensorModule.recycleOrBurn | u16 | {"_enum":["Burn","Recycle"]} | MAP ( netuid ) --> recycle_or_burn |
| subtensorModule.burnRegistrationsThisInterval | u16 | u16 | MAP ( netuid ) --> burn_registrations_this_interval |
| subtensorModule.bondsMovingAverage | u16 | u64 | MAP ( netuid ) --> bonds_moving_average |
| subtensorModule.maxTimelockedCommitsPerHotkey | u16 | u8 | MAP ( netuid ) --> maximum Yuma timelocked commits per hotkey and queue epoch. |
| subtensorModule.burn | u16 | u64 | MAP ( netuid ) --> Burn |
| subtensorModule.minBurn | u16 | u64 | MAP ( netuid ) --> MinBurn |
| subtensorModule.maxBurn | u16 | u64 | MAP ( netuid ) --> MaxBurn |
| subtensorModule.lastAdjustmentBlock | u16 | u64 | MAP ( netuid ) --> Block at last adjustment. |
| subtensorModule.registrationsThisBlock | u16 | u16 | MAP ( netuid ) --> Registrations of this Block. |
| subtensorModule.emaPriceHalvingBlocks | u16 | u64 | MAP ( netuid ) --> Halving time of average moving price. |
| subtensorModule.raoRecycledForRegistration | u16 | u64 | MAP ( netuid ) --> global_RAO_recycled_for_registration |
| subtensorModule.maxEpochsPerBlock | — | u8 | ITEM ( max_epochs_per_block ) |
| subtensorModule.txDelegateTakeRateLimit | — | u64 | ITEM ( tx_delegate_take_rate_limit ) |
| subtensorModule.subtokenEnabled | u16 | bool | MAP ( netuid ) --> If subtoken trading enabled |
| subtensorModule.dissolveCleanupQueue | — | Vec<u16> | ITEM ( dissolve_cleanup_queue ) Networks dissolved but some storage not removed yet |
| subtensorModule.currentDissolveCleanupStatus | — | {"netuid":"u16","phase":"PalletSubtensorSubnetsDissolutionDissolveCleanupPhas... (Option) | ITEM ( current_dissolve_cleanup_status ) dissolve status for the network |
| subtensorModule.networkRegistrationLockId | — | u32 | MAP ( coldkey ) --> lock_id |
| subtensorModule.loadedEmission | u16 | Vec<(AccountId32,u64,u64)> (Option) | MAP ( netuid ) --> (hotkey, se, ve) |
| subtensorModule.consensusByMechanism | u16 | Vec<PerU16> | MAP ( netuid storage index ) --> previous epoch consensus for each mechanism |
| subtensorModule.emission | u16 | Vec<u64> | MAP ( netuid ) --> emission |
| subtensorModule.blockAtRegistration | u16, u16 | u64 | DMAP ( netuid, uid ) --> block_at_registration |
| subtensorModule.identitiesV2 | AccountId32 | {"name":"Bytes","url":"Bytes","githubRepo":"Bytes","image":"Bytes","discord":... (Option) | MAP ( coldkey ) --> identity |
| subtensorModule.subnetIdentitiesV3 | u16 | {"subnetName":"Bytes","githubRepo":"Bytes","subnetContact":"Bytes","subnetUrl... (Option) | MAP ( netuid ) --> SubnetIdentityOfV3 |
| subtensorModule.poolLiquidityTaxBps | — | u16 | Annual pool liquidity tax in basis points (default 0 = off). Applied each block to every non-root subnet's `SubnetTAO` and `SubnetAlphaIn... |
| subtensorModule.pendingPoolLiquidityTax | u16 | (u64,u64,u64) (Option) | Accumulated per-block pool liquidity tax per subnet awaiting epoch or dissolution summary emission: `(start_block, tao_burned, alpha_recy... |
| subtensorModule.stakerYieldHalfLifeBlocks | — | u64 |  |
| subtensorModule.subnetStakerYieldEma | u16 | u64 (Option) | MAP (netuid) --> nano-bps / High-precision EMA of measured alpha-staker yield. Updated once per subnet epoch from nominator dividends aft... |
| subtensorModule.subnetStakerYieldStakePeak | u16 | u64 | MAP (netuid) --> rao / Peak of [`TotalAlphaStaked`] over the current tempo, for the measured-yield denominator (resists unstake-before-ep... |
| subtensorModule.rootStakeUnlockInterval | — | u64 | Minimum number of blocks root (netuid 0) stake must be held before it can be removed from root (via `remove_stake`, move/swap/transfer of... |
| subtensorModule.basketLiquidityCap | — | u16 | --- ITEM --> max share of a subnet's alpha reserve (`SubnetAlphaIn`) a fund may hold on that subnet after a `swap_basket` buy (u16-normal... |
| subtensorModule.betaIndexFundSample | AccountId32 | {"nav":"u64","display":"{\"bits\":\"u128\"}","stake":"{\"bits\":\"u128\"}"} (Option) | --- MAP ( validator_hotkey ) --> the fund's last completed index-sweep sample (see [`BetaIndexFundSampleOf`]). Written by the sweep as it... |
| subtensorModule.basketDepositedTao | AccountId32 | u64 | --- MAP ( validator_hotkey ) --> lifetime realizable TAO value deposited into the basket. Cumulative sum of every deposit's `value_added`... |
| subtensorModule.basketRedeemedTao | AccountId32 | u64 | --- MAP ( validator_hotkey ) --> lifetime TAO redeemed (claimed) out of the basket. Cumulative sum of every claim's realized payout. See ... |
| subtensorModule.networkRegistrationStartBlock | — | u64 | ITEM( NetworkRegistrationStartBlock ) |
| subtensorModule.taoInRefundDeploymentBlock | — | u64 | ITEM( TaoInRefundDeploymentBlock ) |
| subtensorModule.maxMechanismCount | — | u8 | ITEM( max_mechanism_count ) |
| subtensorModule.subnetEmissionWeightsRateLimit | — | u64 | Blocks an owner must wait between subnet emission weight vector updates. Set network-wide through `AdminUtils::sudo_set_subnet_emission_w... |
| subtensorModule.mechanismCountCurrent | u16 | u8 | MAP ( netuid ) --> Current number of subnet mechanisms |
| subtensorModule.burnHalfLife | u16 | u16 | MAP ( netuid ) --> BurnHalfLife (blocks) |
| subtensorModule.burnIncreaseMult | u16 | {"bits":"u128"} | MAP ( netuid ) --> BurnIncreaseMult |
| subtensorModule.collateralLockShare | u16 | u16 | MAP ( netuid ) --> CollateralLockShare (p) Share of the registration price locked as miner collateral instead of burned, normalized so `u... |
| subtensorModule.subnetGammaPrice | u16 | {"bits":"u128"} | MAP ( netuid ) --> gamma_price / The highest price a subnet's alpha mints gamma at: set to the median subnet alpha price at registration,... |
| subtensorModule.subnetGammaEmission | u16 | Vec<(u16,u64)> | MAP ( netuid ) --> gamma shares / The subnet's shares of its alpha emission to other subnets' gamma, in `u64::MAX` parts, in ascending ta... |
| subtensorModule.pendingGammaEmission | u16 | u64 | MAP ( netuid ) --> alpha / The subnet's emission accrued to its gamma shares since they were last allotted it. |
| subtensorModule.unconvertedGammaEmission | u16, u16 | u64 | DMAP ( netuid, target ) --> alpha / Alpha allotted to the subnet's gamma share of the target and not yet converted. |
| subtensorModule.subnetGammaEmissionWhitelisted | u16 | bool | MAP ( netuid ) --> whitelisted / Whether subnets may give the subnet gamma shares. |
| subtensorModule.taoUsdPriceOracle | — | AccountId32 (Option) | ITEM ( oracle ) / The account that feeds the TAO/USD price. |
| subtensorModule.taoUsdPrice | — | {"accepted":"u64","feed":"u64","fedAt":"u64"} (Option) | ITEM ( state ) / The TAO/USD price, once fed. |
| swap.feeRate | u16 | u16 | The fee rate applied to swaps per subnet, normalized value between 0 and u16::MAX |
| swap.swapBalancer | u16 | {"quote":"Perquintill"} | u64-normalized reserve weight |
| swap.balancerTaoReservoir | u16 | u64 | TAO protocol liquidity that could not be injected without exceeding balancer weight bounds. |
| swap.balancerAlphaReservoir | u16 | u64 | Alpha protocol liquidity that could not be injected without exceeding balancer weight bounds. |
| swap.scrapReservoirAlpha | u16 | u64 | Alpha reservoir for scraps of protocol claimed fees. |
| alphaAssets.totalAlphaIssuance | u16 | u64 | Total alpha issuance tracked by the pallet. |
| alphaAssets.alphaBurned | u16 | u64 | Total alpha burned per subnet through this pallet. |
| alphaAssets.alphaRecycled | u16 | u64 | Total alpha recycled per subnet through this pallet. |
| subtensorModule.rootProp | u16 | {"bits":"u128"} | MAP ( netuid ) --> root_prop / The subnet root proportion. (added by hand: missed by the keyword filter; FixedU128<Frac=61> = U96F32, bits/2^32) |
| swap.palSwapInitialized | u16 | bool | Storage to determine whether balancer swap was initialized for a specific subnet. (added by hand: missed by the keyword filter) |

