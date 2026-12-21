# C — Accounts, coldkeys, owners, identities, metagraph (live Finney, spec 600, metadata v16)

The data comes from the live chain at blocks 9,768,286 to 9,768,392 (2026-12-20). The main endpoint was `wss://entrypoint-finney.opentensor.ai:443`. History checks used `wss://archive.chain.opentensor.ai:443`.
Every claim below was checked by a script in `C:/Users/Administrator/AppData/Local/Temp/2/claude/s/480798674204/scratchpad/probe/c_*.mjs`, unless it is marked **UNVERIFIED**.
The working library is `C:/Users/Administrator/AppData/Local/Temp/2/claude/s/480798674204/scratchpad/probe/c_lib.mjs`. It is tested by `c_25_run.mjs`, `c_36_final.mjs` and `c_37_ownerlock.mjs`, and §10 has it in full.

## 0. TL;DR for the backend

| Need | Use | Cost (public endpoint) |
|---|---|---|
| Owner of every subnet | `api.call.subnetInfoRuntimeApi.getAllDynamicInfo()` → `ownerColdkey` and `ownerHotkey`. These match storage `SubnetOwner` and `SubnetOwnerHotkey` on 141 of 141 subnets. | 1 call, about 70 ms, 61 KB |
| Coldkey portfolio | `stakeInfoRuntimeApi.getStakeInfoForColdkey(ck)` + `swapRuntimeApi.currentAlphaPriceAll()` + `system.account(ck)` + `stakeInfoRuntimeApi.getStakeAvailabilityForColdkeys([ck], null)` | about 100 ms in parallel |
| Many coldkeys (watch list) | `getStakeInfoForColdkeys([...])`, up to 500 per call | 142 keys take 217 ms; 500 keys take 523 ms |
| Names | `subtensorModule.identitiesV2` (coldkey identity) and `subtensorModule.subnetIdentitiesV3` (subnet identity). Cache both. | All 1,137 coldkey identities take about 0.6 s; all 136 subnet identities take about 0.13 s |
| Validators of a subnet | `getSelectiveMetagraph(netuid, [0,52,53,54,56,57,60,61,67,68,69])` | 50–130 ms |
| Top holders of a subnet | Background index: `getDelegates()` plus a `TotalHotkeyAlpha` scan, with non-delegate hotkeys attributed to `Owner(hotkey)` | about 35 s per run; covers at least 99.93% of `TotalAlphaStaked` on every subnet |
| Can the owner dump? | `getStakeAvailabilityForColdkeys(owners, netuids)` gives `{total, locked, available}`; `DecayingLock` gives the perpetual flag | 1 batch, about 0.4 s for all subnets |
| Owner takeover risk | `getMostConvictedHotkeyOnSubnet` + `getHotkeyConviction` against 18% of eligible alpha. Ownership really changes by conviction (§7.5). | about 0.15 s per subnet |
| Coldkey history | **None on chain.** You must index events yourself (§6). | — |

## 1. Subnet owners

### 1.1 `api.call.subnetInfoRuntimeApi.getAllDynamicInfo()` → `Vec<Option<DynamicInfo>>`
- 142 entries, all `Some`, netuid 0–141. One call takes **67 ms** and **60,950 bytes**.
- DynamicInfo field order (21 fields):
  `netuid, ownerHotkey, ownerColdkey, subnetName, tokenSymbol, tempo, lastStep, blocksSinceLastStep, emission, alphaIn, alphaOut, taoIn, alphaOutEmission, alphaInEmission, taoInEmission, pendingAlphaEmission, pendingRootEmission, subnetVolume, networkRegisteredAt, subnetIdentity (Option<SubnetIdentityV3>), movingPrice ({bits: i128} = I96F32)`.
- `ownerColdkey` and `ownerHotkey` are `AccountId32`. `.toString()` already returns SS58 with prefix 42. Example for SN64 Chutes: coldkey `5FRYKhbmfXPDoHdUUDMx27E3HuMvAzwjzFMMq3rNurUhAyS9`, hotkey `5CS3g6nVJM6ouns8n9buN9CzFf2C1YDHVcVGRcxoirKs2xbV`.
- `subnetName` and `tokenSymbol` are `Vec<Compact<u8>>`. Decode with `u8aToString(Uint8Array.from(v.map(c => c.toNumber())))`, which gives `"Chutes"` and `"ش"`. Symbols are Unicode, not ASCII.

### 1.2 Comparison with storage (`c_4_owners.mjs`)
- `subtensorModule.subnetOwner.entries()` + `subnetOwnerHotkey.entries()` take 153 ms and return 141 entries each. They match DynamicInfo exactly on all 141 subnets.
- Netuid 0 (root) has **no stored entry**. Both storage and DynamicInfo give the all-zero account `5C4hrfjw9DjXZTzV3MwzrrAr9P1MJhSrvWGWqi1eSuyUpnhM`, which is `encodeAddress(new Uint8Array(32), 42)`. Treat root as having no owner.
- There are **142 distinct owner coldkeys for 142 subnets**. Right now no coldkey owns more than one subnet.
- `ownerHotkey == ownerColdkey` on 16 subnets: 0, 1, 6, 8, 9, 12, 13, 29, 32, 41, 43, 50, 60, 61, 126, 132.
- **The owner hotkey is not always controlled by the owner coldkey.** `subtensorModule.owner(hotkey)` (hotkey → controlling coldkey) differs from `ownerColdkey` on SN0, SN4 and SN92.
  - SN4: hotkey `5ERJLYPF…` is controlled by `5Fsaw8RJ1ptAf4kikHk6d8PVHS7vEd4whjccrFKKrCZ8XFRT`, but the owner is `5CXGPMnq9RCCLUEvp9G2iUuabw69TSFM155UVS1S4Zmusaxv`.
  - When you track an owner, track both keys.
- Subnet leases: `SubnetLeases`, `SubnetUidToLeaseId` and `SubnetCreatedViaLease` are all empty. No subnet is leased today. The lease struct is `{beneficiary, coldkey, hotkey, emissionsShare: Percent, endBlock: Option<u32>, netuid, cost}`.
- `SubnetState(netuid)` is an enum: `Registered | Started | PendingDissolution | Dissolving`. Today 139 subnets are `Started` and 3 are `Registered`.

### 1.3 SS58
- `api.registry.chainSS58 === 42`, `chainDecimals [9]`, `chainTokens ['TAO']`.
- `encodeAddress(decodeAddress(x), 42)` round-trips. `api.registry.createType('AccountId32', pubkey).toString()` gives the same string.
- Normalise user input from any prefix with `encodeAddress(decodeAddress(input), 42)`. For example, the prefix-0 address `14MqU2rq…` maps to `5FRYKhbm…`.
- Validate input with `checkAddress(addr, 42)`, which returns `[true, null]` or `[false, 'Invalid decoded address checksum']`.

### 1.4 How owners change over time (archive, `c_22`/`c_23`)
- Compared with **7 days ago**, 6 subnets have a new `SubnetOwner`; with 30 days ago, 16; with 90 days ago, 33 (18 of those because the subnet was re-registered).
- The cause was found for two of them:
  - **SN66** changed at block 9,765,436 through a `subtensorModule.ColdkeySwapped {oldColdkey, newColdkey}` event in an extrinsic.
  - **SN74** changed at block 9,765,393 through `SubnetOwnerChanged {netuid, oldColdkey, newColdkey}` plus `SubnetOwnerHotkeySet(74, hotkey)`, both in the **Initialization phase**. This was a takeover by lock conviction; see §7.5.
- `ColdkeySuccessor(old)` and `ColdkeyRoot(new)` (lineage maps, `Blake2_128Concat AccountId32 → AccountId32`) are set for 27 current owners. However, they were **empty for the SN66 swap** that emitted `ColdkeySwapped`, so they are not complete. Follow owners through `ColdkeySwapped`, `SubnetOwnerChanged` and `SubnetOwnerHotkeySet` events instead.

## 2. Positions of a coldkey (`c_5`, `c_6`, `c_18`, `c_19`)

### 2.1 `stakeInfoRuntimeApi.getStakeInfoForColdkey(coldkey)` → `Vec<StakeInfo>`
StakeInfo field order and meaning, each verified against storage on a pinned block:

| # | field (JS name) | type | unit / meaning (verified) |
|---|---|---|---|
| 0 | `hotkey` | AccountId32 | hotkey the stake sits on |
| 1 | `coldkey` | AccountId32 | owner of the position |
| 2 | `netuid` | Compact<u16> | subnet |
| 3 | `stake` | Compact<u64> (AlphaBalance) | **alpha in rao (1e9)**. On netuid 0 it is TAO in rao. It equals `floor(TotalHotkeyAlpha(hk,n) × AlphaV2(hk,ck,n) / TotalHotkeySharesV2(hk,n))`, within ±1 rao, in 16 of 16 checks. |
| 4 | `locked` | Compact<u64> | **Always 0** across 2,372 positions, including positions with real locks and miner collateral. Do not use it; use `getStakeAvailabilityForColdkeys`. |
| 5 | `emission` | Compact<u64> (AlphaBalance) | **Equals `AlphaDividendsPerSubnet(netuid, hotkey)`**: the whole hotkey's alpha dividends for the last tempo. It is not this position's earnings (a 0.001 α position showed 1.5 α "emission"). |
| 6 | `taoEmission` | Compact<u64> | always 0 (legacy) |
| 7 | `drain` | Compact<u64> | always 0 observed |
| 8 | `isRegistered` | bool | `== Uids(netuid, hotkey).isSome`: the hotkey has a UID on that subnet. Stake can sit on unregistered parent hotkeys. |

- Sample (SN64 owner): `{hotkey: 5CS3g6nV…, coldkey: 5FRYKhbm…, netuid: 64, stake: 779007858051628 (=779,007.86 α), locked: 0, emission: 32106340086, taoEmission: 0, drain: 0, isRegistered: true}`.
- Dust rows exist, such as `stake: 1` (1 rao), so filter on `stake > 0` plus a display threshold. The full sweep had no zero-stake rows.
- Timing: 53–59 ms per call. Size ranges from 160 B (2 positions) to 9.5 KB (121 positions). An empty coldkey returns `[]` in 54 ms.

### 2.2 `getStakeInfoForColdkeys([ck...])` → `Vec<(AccountId32, Vec<StakeInfo>)>`
- Results come back in input order.
- 5 keys: 68 ms. 142 owner keys: **217 ms**, 812 positions, 68 KB. 500 keys: **523 ms**, 1,704 positions, 148 KB.

### 2.3 Balance: `api.query.system.account(ck)`
- Shape: `{nonce, consumers, providers, sufficients, data: {free, reserved, frozen, flags}}`, all u128 in rao. Example: `free 216796498, reserved 159000000, frozen 0, flags 0x80000000000000000000000000000000` (new Balances logic).
- `api.consts.balances.existentialDeposit` = **500 rao**.
- Transferable is `free − max(0, frozen − reserved)`. Subtract the ED as well if keep-alive applies.
- Timing: about 50 ms single; `.multi(142)` takes 83 ms.
- `reserved` is typically the proxy deposit. For example, the SN64 owner's 0.159 TAO reserve equals the `Proxy.Proxies` deposit.

### 2.4 Valuing positions in TAO
- Spot price: `swapRuntimeApi.currentAlphaPriceAll()` returns `Vec<{netuid, price: u64}>` in 48 ms. `price` is **TAO rao per 1 alpha**, and netuid 0 is `1000000000`.
  - `currentAlphaPrice(64)` returned 52,336,954, which is 0.052337 τ/α and equals `taoIn/alphaIn` from DynamicInfo.
  - `movingPrice.bits / 2^32` is the EMA price (0.0531).
- Spot value: `valueRao = stakeRao * priceRao / 1e9`. Use BigInt.
- Realisable value: `swapRuntimeApi.simSwapAlphaForTao(netuid, alphaRao)` → `{taoAmount, alphaAmount, taoFee, alphaFee, taoSlippage, alphaSlippage}`.
  - Example: the SN64 owner's 49,716 α of available stake → `taoAmount 2,563.46 τ` (spot 2,602 τ), `taoSlippage 38.58 τ`, `alphaFee 25.03 α`.
- Example portfolio (SN4 owner `5CXGPMnq…`): 94 positions worth 51,380 τ, 10.9 τ free. The top position is SN4 at 959,244 α × 0.0490 = 47,003 τ.

### 2.5 Locked versus available: `getStakeAvailabilityForColdkeys(coldkeys: Vec<AccountId32>, netuids: Option<Vec<u16>>)`
- Returns `BTreeMap<AccountId32, BTreeMap<netuid, {total, locked, available}>>` in alpha rao, **summed over the coldkey's hotkeys on that subnet**. Pass `null` to get all subnets.
- Speed: 393 coldkeys across all subnets took 1,048 ms and returned 1,726 rows. Exactly 510 rows had `locked > 0`, which matches the 510 `Lock` entries.
- `locked` is the lock mass, rolled forward to the current block.
- `available = total − locked − miner collateral`. Checked on SN24 coldkey `5GNhvqfF…`: total 2,559,834,324, `MinerCollateral.locked` 73,623,717, available 2,486,210,607, locked 0.

## 3. Identities and names (`c_10`, `c_12`)

### 3.1 Coldkey identity: `subtensorModule.identitiesV2(AccountId32)` → `Option<ChainIdentityV2>`
- Fields, all `Bytes`: `name, url, githubRepo, image, discord, description, additional`.
- Size and speed:
  - 1,137 entries in total.
  - A full scan with `entriesPaged` (pageSize 1000) takes 0.5–0.63 s.
  - `.multi(142)` takes 75 ms.
  - **90 of 142 owner coldkeys** have an identity. Some are placeholders such as "Owner64".
- Example: `{"name":"Main Gradients Team Validator","url":"sn56.io","image":"https://…/gradientslogo.png","discord":"besimray",…}`.
- Decoding: `toJSON()` returns hex. `toHuman()` returns text for printable UTF-8. The reliable way is `u8aToString(bytes.toU8a(true))`.
- Set by `setIdentity(name,url,githubRepo,image,discord,description,additional)`, which emits `ChainIdentitySet(coldkey)`.

### 3.2 Subnet identity: `subtensorModule.subnetIdentitiesV3(u16)` → `Option<SubnetIdentityV3>`
- Fields, all `Bytes`: `subnetName, githubRepo, subnetContact, subnetUrl, discord, description, logoUrl, additional`.
- 136 entries; `entries()` takes 134 ms and a single query 50 ms. Missing for SN 0, 16, 59, 109, 138 and 140.
- The same data is in `DynamicInfo.subnetIdentity` and `Metagraph.identity`. Use the name and symbol from DynamicInfo as the fallback.
- Example for SN64: `{"subnetName":"Chutes","githubRepo":"https://github.com/chutesai/chutes","subnetContact":"support@chutes.ai","subnetUrl":"https://chutes.ai","discord":"https://discord.gg/chutes","description":"Breakthrough Serverless Compute for AI, At Scale.","logoUrl":"https://storage.googleapis.com/chutes-random/logo-chutes.png","additional":"Chutes is a subnet operated by …"}`.
- Events: `SubnetIdentitySet(netuid)` and `SubnetIdentityRemoved(netuid)`.

### 3.3 Hotkey and validator names
- There is no separate hotkey identity. `Metagraph.identities[uid]` equals `IdentitiesV2(coldkeys[uid])`, verified on 40 of 40 UIDs.
- To name any hotkey, use `IdentitiesV2(Owner(hotkey))`.

### 3.4 `delegateInfoRuntimeApi.getDelegates()` → `Vec<DelegateInfo>`. **Heavy.**
- Cost: 9,455 delegates, **9.5–15.3 s**, **5.6 MB**, 97,158 nominator entries, about 283k (coldkey, netuid) stake pairs.
- DelegateInfo fields:
  - `[0] delegateSs58`
  - `[1] take: Compact<PerU16>` (11796 = 18.00%)
  - `[2] nominators: Vec<(AccountId32, Vec<(Compact<u16> netuid, Compact<u64> alphaRao)>)>`. This includes the hotkey owner's own stake, and the values are exact alpha.
  - `[3] ownerSs58`
  - `[4] registrations: Vec<Compact<u16>>`
  - `[5] validatorPermits: Vec<Compact<u16>>`
  - `[6] returnPer1000: Compact<u64>`
  - `[7] totalDailyReturn: Compact<u64>`
- No names. 1,491 of 9,455 delegates resolve a name through the owner coldkey's identity. Top delegates by nominator count: Taostats (14,884), tao.bot (9,667), TAO.com (8,824), Openτensor Foundaτion (5,319).
- `getDelegate(hotkey)` takes 1.7 s and returns 845 KB for the top delegate, because it carries every nominator. `getDelegated(coldkey)` takes 163 ms and returns 94 rows of `(DelegateInfo, (netuid, stake))`.
- Storage `Delegates(hotkey)` is a ValueQuery with **default 11796**, so a non-delegate hotkey also reads as 18%. Use the key set from `getDelegates` to tell whether a hotkey is a real delegate.

## 4. Metagraph (`c_11`, `c_12`, `c_20`, `c_30`)

### 4.1 `subnetInfoRuntimeApi.getMetagraph(netuid)` → `Option<Metagraph>`, 75 fields
Field indexes 0–74:
`0 netuid, 1 name, 2 symbol, 3 identity, 4 networkRegisteredAt, 5 ownerHotkey, 6 ownerColdkey, 7 block, 8 tempo, 9 lastStep, 10 blocksSinceLastStep, 11 subnetEmission, 12 alphaIn, 13 alphaOut, 14 taoIn, 15 alphaOutEmission, 16 alphaInEmission, 17 taoInEmission, 18 pendingAlphaEmission, 19 pendingRootEmission, 20 subnetVolume, 21 movingPrice, 22 rho, 23 kappa, 24 minAllowedWeights, 25 maxWeightsLimit, 26 weightsVersion, 27 weightsRateLimit, 28 activityCutoff, 29 maxValidators, 30 numUids, 31 maxUids, 32 burn, 33 difficulty, 34 registrationAllowed, 35 powRegistrationAllowed, 36 immunityPeriod, 37 minDifficulty, 38 maxDifficulty, 39 minBurn, 40 maxBurn, 41 adjustmentAlpha, 42 adjustmentInterval, 43 targetRegsPerInterval, 44 maxRegsPerBlock, 45 servingRateLimit, 46 commitRevealWeightsEnabled, 47 commitRevealPeriod, 48 liquidAlphaEnabled, 49 alphaHigh, 50 alphaLow, 51 bondsMovingAvg, 52 hotkeys, 53 coldkeys, 54 identities (Vec<Option<ChainIdentityV2>>), 55 axons (AxonInfo{block,version,ip:u128,port,ipType,protocol,placeholder1,placeholder2}), 56 active, 57 validatorPermit, 58 pruningScore, 59 lastUpdate, 60 emission, 61 dividends, 62 incentives, 63 consensus, 64 trust, 65 rank, 66 blockAtRegistration, 67 alphaStake, 68 taoStake, 69 totalStake, 70 taoDividendsPerHotkey Vec<(AccountId32,Compact<u64>)>, 71 alphaDividendsPerHotkey, 72 collateralLocked, 73 collateralMin, 74 collateralEarned`.
Every per-UID vector is indexed by UID.

| call | UIDs | time | bytes |
|---|---|---|---|
| getMetagraph(24), the largest subnet | 1024 | 202 ms | 205,888 |
| getMetagraph(64) | 256 | 70 ms | 51,081 |
| getMetagraph(0), root | 64 | 58 ms | 20,052 |
| getMetagraph(141), the smallest subnet | 4 | 50 ms | 1,519 |
| getAllMetagraphs() | 142 subnets | 6.9 s | 6.79 MB |
| getSelectiveMetagraph(24, 6 fields) | 1024 | 96 ms | 77,941 |
| getSubnetState(64) | 256 | 165 ms | 58,114 |

`SubnetworkN`: 108 subnets have 256 UIDs. The largest are SN24 (1024) and SN120 (1000), then 579, 512 and 439. The smallest is SN141 (4).

Semantics (verified):
- **Validators and miners.** A UID is a validator when `validatorPermit[uid]` is true. This set equals the `validators` list at selective index 72.
  - SN64: 22 validators, 234 miners.
  - SN24 has `maxValidators = 1`, so 1 validator.
  - Root has 48 permits out of 64 UIDs.
- **Stake.** `alphaStake[uid]` is the alpha on that hotkey on this subnet, in rao. `taoStake[uid]` is the hotkey's root stake in TAO rao.
  - `totalStake = alphaStake + TaoWeight × taoStake`, where `TaoWeight = subtensorModule.taoWeight()` = 3320413933267719290 / 2^64 = **0.18**. The ratio was checked at 0.17999999993 on 4 subnets.
  - Subnet total stake is `Σ alphaStake` (alpha) or `Σ totalStake` (weighted).
- **Emission.** `emission[uid]` is the alpha in rao that the UID earned **in the last epoch**. On SN64 and SN4, Σ = 295.2 α ≈ (tempo + 1 = 361 blocks) × `alphaOutEmission` (1 α per block) × 82%; the owner takes the other 18%.
- **Shares.** `dividends`, `incentives`, `consensus` and `trust` are PerU16 (divide by 65535); Σ dividends ≈ 65535.
- **Dividend vectors.** `alphaDividendsPerHotkey` holds alpha rao per hotkey. `taoDividendsPerHotkey` was all 0.
- **Top validators** = permit holders sorted by `totalStake`. SN64 example: tao.bot 995,495 (div 28.2%, take 0%); Chutes / SN64 Primary Validator 943,149; Owner64 882,238 (take 18%); Yuma, a DCG Company; Kraken.

### 4.2 `getSelectiveMetagraph(netuid, metagraph_indexes: Vec<u16>)`
- **The indexes are field positions in the `SelectiveMetagraph` struct (0–76).** This was verified by probing each index from 0 to 80.
- Indexes 0–71 match the Metagraph list above. Then come `72 validators (Vec<Compact<u16>> = UIDs with a permit), 73 commitments (Vec<(AccountId32, Vec<Compact<u8>>)>, raw bytes; 779 rows on SN64, 83 KB), 74 collateralLocked, 75 collateralMin, 76 collateralEarned`.
- Indexes 77 and above are ignored. Fields you do not ask for come back `null`, so `.unwrap()` the Options you requested.
- **Gotcha:** `netuid` is `0` in the response unless index 0 is in the list.
- A cheap validator view: `[0,52,53,54,56,57,60,61,67,68,69]`.

### 4.3 `getSubnetState(netuid)` → `Option<SubnetState>`
- Fields: `netuid, hotkeys, coldkeys, active, validatorPermit, pruningScore, lastUpdate, emission, dividends, incentives, consensus, trust, rank, blockAtRegistration, alphaStake, taoStake, totalStake, emissionHistory`.
- `emissionHistory` is a `Vec<Vec<Compact<u64>>>` with dimensions [142 netuids][256 UIDs]. Its meaning (apparently each hotkey's emission per netuid) is **UNVERIFIED**.
- The selective metagraph is cheaper for anything a trader needs.

## 5. Holders: who holds a subnet's alpha (`c_13`–`c_17`, `c_26`)

### 5.1 Storage model (verified)
- **The `AlphaAssets` pallet has no per-account balances.** It has only per-subnet totals, keyed by `Twox64Concat u16 → u64`: `TotalAlphaIssuance`, `AlphaBurned` and `AlphaRecycled`. Its `Account`, `Locks` and similar items belong to Balances (TAO).
- Alpha is held as share-pool stake:
  - `AlphaV2`: NMap `(hotkey Blake2_128Concat, coldkey Blake2_128Concat, netuid Identity) → SafeFloat {mantissa: u128, exponent: i64}`. Its value is **`mantissa × 10^exponent`**, base 10, verified.
  - `TotalHotkeySharesV2(hot, netuid)` → SafeFloat. `TotalHotkeyAlpha(hot, netuid)` → u64 alpha rao.
  - Position alpha = `TotalHotkeyAlpha × share / TotalHotkeyShares`.
  - `AlphaSharePoolEpoch(hot, n)` and `AlphaShareEpoch(hot, cold, n)`: a row stamped with an older epoch is treated as absent. All sampled rows matched.
  - `TotalAlphaStaked(netuid) == Σ_hotkey TotalHotkeyAlpha(hotkey, netuid)`, exactly 1.000000 on every subnet.
- **The netuid is the last key part**, so you cannot iterate one subnet by prefix.

### 5.2 Measured costs and coverage
| approach | cost | coverage of TotalAlphaStaked |
|---|---|---|
| `TotalHotkeyAlpha` full scan (`entriesPaged`, 1000 per page) | 45.9k rows, 12–13 s | gives hotkey totals only |
| `AlphaV2.entriesPaged({args:[hotkey]})` | 54 rows in 108 ms (SN64 owner hotkey); a big validator has 38.5k rows across all subnets | exact, but each hotkey covers all subnets |
| metagraph hotkeys → AlphaV2 (SN141) | 38.5k rows, 17 s | **88%**: misses unregistered parent hotkeys |
| `StakingColdkeysByIndex` (52,930 keys) → `getStakeInfoForColdkeys` × 106 | 68 s, 207k positions, 17.8 MB | **median 40%** (100% on root). This index is **not** a list of all stakers. |
| `getDelegates()` nominators | 9.5–15 s, 5.6 MB | median **99.16%**; worst SN141 14%, SN113 44.5%, SN36 59.6% |
| **getDelegates + non-delegate `TotalHotkeyAlpha` attributed to `Owner(hk)`** (`buildHolderIndex`) | **about 35 s** (15 + 13 + 7) | **≥ 99.93% on every subnet** |

- The 29,634 non-delegate hotkeys with alpha (32k (hk, netuid) rows) are mostly miners. In a sample of 40, each hotkey had **exactly 1 staker, and it equalled `Owner(hk)`**, so attributing to `Owner(hk)` is accurate for this set.
- For delegate hotkeys, Σ nominators equals `TotalHotkeyAlpha` up to rounding dust (for example 13 vs 20 rao).
- **Recommendation:** run `buildHolderIndex()` (§10) as a background job every 15–60 minutes and serve top-N from memory.
- An exact alternative is a full `AlphaV2` scan (about 315k rows) plus share and total scans. Its cost is **UNVERIFIED**; the estimate is 1–3 minutes.
- SN64 top 5 holders (index output):

| rank | holder | alpha | share of staked | spot value |
|---|---|---|---|---|
| 1 | Owner64 `5FRYKhbm…` [OWNER] | 779,008 α | 29.93% | ≈ 40,772 τ |
| 2 | `5HMtFEQ9…` | 195,633 α | 7.52% | — |
| 3 | `5FqqXKb9…` | 64,587 α | — | — |
| 4 | `5FZt2zQM…` | 58,902 α | — | — |
| 5 | `5GF87Rts…` | 51,099 α | — | — |

  SN64 has 11,818 holders.
- Special holders worth labelling in the UI:
  - Pallet-derived accounts starting `5EYCAe5…`:
    - subtensor pallet: `5EYCAe5jLQhn6ofDSvqF6iY53erXNkwhyE1aCEgvi1NNs91F`
    - subnet accounts from `getSubnetAccountId(n)`, such as `5EYCAe5jLQhn6ofDSw8caRPiDJ7AgBRh4CABSaeQJqM278gq` for SN64
    - burn: `5EYCAe5fvqwE4eNE7ddxEfasPGZe11e6SWKvos7FUXP2LUrp`
    - lending: `5EYCAe5fvncY7H37SodPa4mjJ8mZwrx1SNofxQCeQ5bedKAw`
    - limit orders: `5EYCAe5fvncY7Q8kfKUv3CcjBX3GjPFR5qKrdG53mYvQGX8d`
    - crowdloan: `5EYCAe5fvncWtwXjyNAdoCJk9VrtAEBeZMhqDYjehWX97cWb`
  - **Whale `5HMtFEQ9Kw3j4mKyQKX17HutMSB5o1jLWbFMTGgVkzeS8CCx`:** no identity, nonce 0, no proxies, 286 positions worth about 258,870 τ, and locked alpha on 105 subnets, often locked to the owner hotkey. For example, all of SN4's owner-hotkey conviction comes from its lock. Who controls it is **UNVERIFIED**; a multisig is likely.

## 6. Coldkey activity history
**Confirmed: there is no per-coldkey history on chain.** Storage keeps only current state and a few "last" markers:
- `system.account.nonce` counts signed transactions only. **Proxy- and multisig-dispatched actions do not increase it.** The whale above and the SN120 owner both have nonce 0; the SN120 owner acts through an `Owner`-type proxy.
- `subtensorModule.lastTxBlock(key)` is a rate-limit marker (0 for the SN64 owner). `lastColdkeyHotkeyStakeBlock(cold, hot)` covers root stake only.
- `subtensorModule.stakingHotkeys(cold)` → `Vec<AccountId32>`: hotkeys the coldkey currently stakes to (3 for the SN64 owner).
- `ownedHotkeys(cold)` → `Vec<AccountId32>`: hotkeys it controls (2).
- `coldkeySwapAnnouncements(cold)` → `Option<(u32 block, H256)>` and `coldkeySwapDisputes(cold)` show a **pending coldkey swap**, which is a useful early warning.
- `proxy.proxies(cold)` → `(Vec<{delegate, proxyType, delay}>, deposit)`. Example: the SN64 owner has NonCritical, Staking and Transfer proxies. Watch the proxy addresses as well, because extrinsics are signed by the proxy while events carry the real coldkey.
- For history, index events per block: StakeAdded, StakeRemoved, StakeMoved, StakeTransferred, StakeSwapped, ColdkeySwapped, StakeLocked, StakeUnlocked, LockMoved, PerpetualLockUpdated, SubnetOwnerChanged, SubnetOwnerHotkeySet, ChainIdentitySet and SubnetIdentitySet. Layouts are in B_events.md.
- The archive endpoint enforces a "historical work" budget. Too many historical calls fail with `RpcError -32004: Historical work rate limit exceeded {"budget":"historical_references"}`.

## 7. Locks, conviction and whether an owner can dump (`c_7`, `c_9`, `c_19`, `c_21`, `c_32`–`c_37`)

### 7.1 Storage
- `Lock(coldkey B2, netuid Id, hotkey B2)` → `LockState {lockedMass: u64 alpha rao, conviction: FixedU128 {bits: u128} (U64F64; bits/2^64 = alpha rao), lastUpdate: u64 block}`. A full scan of 510 entries takes 335 ms.
  - There is one lock per (coldkey, netuid). The `lockStake` docs say a top-up must target the same hotkey, and `moveLock` resets conviction to 0.
- `LockingColdkeys(netuid, hotkey, coldkey)` → `()`: reverse index of who locks to a hotkey.
- `HotkeyLock(netuid, hotkey)` aggregates **perpetual** locks (159 entries). `DecayingHotkeyLock(netuid, hotkey)` aggregates **decaying** locks (84 entries).
- `DecayingLock(coldkey, netuid)` → bool. **`Some(false)` means the lock is perpetual; no entry means it decays.** There are 343 entries, all `false`.
- `OwnerCutAutoLockEnabled(netuid)` is true on 12 subnets: 17, 31, 53, 64, 70, 73, 76, 87, 90, 122, 132, 135. On these the owner cut is auto-locked.
- Rates:
  - `UnlockRate = 934,866` blocks: e-folding time of locked mass, half-life 648,000 blocks ≈ **90 days**.
  - `MaturityRate = 311,622` blocks: half-life 216,000 blocks ≈ **30 days** for conviction to grow.
- `SubnetLocked` and `LargestLocked` were 0 on the sampled subnets (legacy).
- Calls: `lockStake(hotkey, netuid, amount)`, `addStakeAndLock(hotkey, netuid, amountStaked, limitPrice, allowPartial)` (adds a `FlowLockBonusBps` bonus), `moveLock(destinationHotkey, netuid)`, `setPerpetualLock(netuid, enabled)`, `setRejectLockedAlpha(enabled)`.
  - Locked alpha can be **transferred** to coldkeys that opt in. Coldkeys reject locked alpha by default.

### 7.2 Formulas checked on chain
- **Decaying lock mass:** `mass(now) = mass × exp(−Δblocks / UnlockRate)`. Three locks matched to 6 digits; for example Δ = 681,681 gives a ratio of 0.482307 on both sides.
- **Perpetual lock mass:** constant. Δ = 881,792 blocks showed no change.
- **Perpetual conviction:** `conv(now) = mass − (mass − conv)·exp(−Δ/MaturityRate)`. For the SN43 challenger over 7,200 blocks the prediction was 24,555.8 and the chain showed 24,556.1.
- **Owner-hotkey locks have conviction equal to locked mass immediately.** On SN74 after the takeover, conviction is 991,341.5 against a mass of 514,254 + 477,101. Before the takeover the same hotkey had 676,858.
- The formula for **decaying-lock conviction** is **UNVERIFIED**; it can exceed the mass after decay. Use `getColdkeyLock`, which returns rolled values.

### 7.3 Runtime APIs (each about 50 ms)
- `stakeInfoRuntimeApi.getColdkeyLock(coldkey, netuid)` → `Option<LockState>`, rolled forward to the current block.
  - Example: `{"lockedMass":44294878866791,"conviction":{"bits":"0x0000284934852d670000000000000000"},"lastUpdate":9768302}`. Read the conviction with `bits.toBigInt() >> 64n`.
  - According to the source it also adds any lending buy-long side lock (**UNVERIFIED** on chain).
- `getHotkeyConviction(hotkey, netuid)` → `FixedU128 {bits}`: the aggregate rolled conviction of every lock pointing at the hotkey, perpetual plus decaying.
- `getMostConvictedHotkeyOnSubnet(netuid)` → `Option<AccountId32>`, the "king".
  - It is `None` on subnets with no locks: 24 subnets (16, 26, 36, 47, 57, 59, 78, 84, 86, 108, 109, 113, 116, 129–131, 133, 134 and 136–141).
  - Otherwise it equals `ownerHotkey` on 116 subnets. The exceptions are SN43 (a challenger) and SN126 (a second hotkey of the same owner).
- **Use `getStakeAvailabilityForColdkeys`** (§2.5) for unlocked and available amounts.

### 7.4 Owner float today (`getOwnerFloat`, 141 subnets, 0.42 s)
- 63 of 141 owners have locked alpha on their own subnet. 46 of those locks are perpetual. No owner is fully locked.

| SN | owner α | locked | available | perpetual | % of alphaOut | ≈ τ (spot) |
|---|---|---|---|---|---|---|
| 51 | 569,856 | 522,349 | 47,507 | yes | 11.7 | 53,856 |
| 4 | 960,048 | 0 | **960,048** | no | 22.4 | 47,043 |
| 64 | 779,008 | 729,292 | 49,716 | yes | 21.9 | 40,772 |
| 8 | 1,045,024 | 990,000 | 55,024 | yes | 24.3 | 39,212 |
| 93 | 938,859 | 270,000 | 668,859 | yes | 22.1 | 11,903 |
| 77 | 2,373,858 | 200,000 | 2,173,858 | yes | 64.6 | 9,445 |
| 12 | 1,603,211 | 0 | 1,603,211 | no | 38.3 | 7,134 |

### 7.5 Ownership follows lock conviction
The rule comes from the subtensor source on GitHub `main` (`pallets/subtensor/src/staking/lock.rs`, `change_subnet_owner_if_needed`) and was **verified on chain**. At each subnet epoch:
1. The subnet must be at least `ONE_YEAR = 2,629,800` blocks old.
2. The king is the hotkey with the highest rolled conviction, summed over `HotkeyLock` and `DecayingHotkeyLock`.
3. The king's conviction must be greater than **18% × eligible alpha**, where `eligible = SubnetAlphaOut − SubnetProtocolAlpha − AlphaAssets.AlphaBurned`.
4. `Owner(king)` must differ from `SubnetOwner`.

If all four hold, then `SubnetOwner := Owner(king)` and `SubnetOwnerHotkey := king`, and the events `SubnetOwnerChanged` and `SubnetOwnerHotkeySet` fire.

Evidence:
- **SN74** at block 9,765,392: king conviction was 676,858 α, which is **18.0018%** of 3,759,948 eligible. The owner changed at block 9,765,393. That block is SN74's epoch block, because `LastEpochBlock` jumped to 9,765,393.
- **Now:** 117 subnets have a king, and 33 of those kings are above 18%. All 33 are controlled by the current owner. That is consistent with the rule: no change is pending.
- **Contested now:**
  - **SN43:** challenger hotkey `5CfFz9b4…`, controlled by `5GvKuqfz…`. Its conviction is 24,581 α against a threshold of 306,646 α (8% of the way) and it is maturing toward its 507,542 α perpetual lock. The ETA estimate is about 38 days if nothing changes.
  - **SN4:** the king is the owner hotkey, but it is controlled by `5Fsaw8RJ…`. Ownership would move to that coldkey if conviction passes 18% (now 35% of the threshold).
  - **SN92:** younger than one year.
- Because owner-hotkey conviction equals mass immediately (§7.2), a new owner is entrenched as soon as the takeover happens.

## 8. Timings (public endpoint, single client)
| call | time |
|---|---|
| connect (`ApiPromise.create`) | about 0.9 s |
| getAllDynamicInfo | 67 ms |
| subnetOwner.entries + subnetOwnerHotkey.entries | 153 ms |
| getStakeInfoForColdkey | 53–59 ms |
| getStakeInfoForColdkeys | 142 keys 217 ms; 500 keys 523 ms |
| getStakeAvailabilityForColdkeys | 393 keys 1,048 ms |
| system.account.multi(142) | 83 ms |
| currentAlphaPriceAll | 48 ms |
| identitiesV2 full scan (1,137) | 0.5–0.63 s |
| subnetIdentitiesV3.entries (136) | 134 ms |
| getDelegates | 9.5–15.3 s, 5.6 MB |
| getMetagraph | 50–202 ms |
| getAllMetagraphs | 6.9 s, 6.8 MB |
| getSelectiveMetagraph | 50–130 ms |
| getSubnetState | 165 ms |
| Lock full scan (510) | 335 ms |
| getMostConvictedHotkeyOnSubnet × 142 (10 concurrent) | 1.07 s |
| TotalHotkeyAlpha scan | 12–13 s |
| owner.multi, about 30k hotkeys in 1,000-key chunks | about 7 s |
| buildHolderIndex | about 35 s |
| getOwnerMap | 0.3 s without conviction; 1.25 s with |
| getColdkeyPortfolio | about 100 ms |
| getTakeoverMeter | 105–150 ms |

## 9. Codec gotchas (verified)
- `toJSON()` returns **hex strings for integers above 2^53**. Examples: `TotalStake` gives `"0x001ad2930cd5d182"`, and u64 max gives `"0xffffffffffffffff"`. Smaller values come back as plain numbers.
- `toPrimitive()` returns a decimal string for big values. `toHuman()` adds thousands separators (`"64,800,000,000"`).
- **Always read amounts with `.toBigInt()`.**
- `ParentKeys` and `ChildKeys` proportions are u64, where `0xffffffffffffffff` = 100%.
- Option results: check `isSome` and `isNone`, then `unwrap()`. Storage ValueQuery items return defaults; for example `Delegates` returns 11796 and `SubnetOwner(0)` returns the zero account.
- Pin one block for consistent multi-call snapshots with `const at = await api.at(await api.rpc.chain.getFinalizedHead())`. Both `at.call.*` and `at.query.*` work at that block.

## 10. Working code (`c_lib.mjs`, run by c_25, c_36 and c_37)
```js
// c_lib.mjs — verified helpers for accounts/owners/identities/metagraph (spec 600, metadata v16)
import { u8aToString } from '@polkadot/util';

export const RAO = 1_000_000_000n;
export const toUnits = (rao) => Number(rao) / 1e9;                      // rao (BigInt) -> TAO/alpha float (display only)
const bytesToStr = (b) => (b && b.length ? u8aToString(b.toU8a(true)) : ''); // Bytes codec -> utf8
const vecU8ToStr = (v) => u8aToString(Uint8Array.from(v.map((c) => c.toNumber()))); // Vec<Compact<u8>> -> utf8
const fixedU64F64 = (bits) => Number(bits.toBigInt()) / 2 ** 64;          // FixedU128 (U64F64) -> float
const fixedI96F32 = (bits) => Number(bits.toBigInt()) / 2 ** 32;          // I96F32 (movingPrice) -> float

/** Decode a ChainIdentityV2 / SubnetIdentityV3 codec into a plain {field: string} object. */
export function decodeIdentity(codec) {
  if (!codec || codec.isNone) return null;
  const id = codec.unwrap ? codec.unwrap() : codec;
  return Object.fromEntries(Object.keys(id.toJSON()).map((k) => [k, bytesToStr(id[k])]));
}

/** All prices in one call: Map<netuid, priceRaoPerAlpha (BigInt)>; netuid 0 = 1e9 (1 TAO). */
export async function getPriceMap(api) {
  const all = await api.call.swapRuntimeApi.currentAlphaPriceAll();
  return new Map(all.map((p) => [p.netuid.toNumber(), p.price.toBigInt()]));
}

/** All coldkey identities (≈1.1k entries, ~0.6 s). Map<ss58, {name,url,githubRepo,image,discord,description,additional}> */
export async function getAllColdkeyIdentities(api) {
  const out = new Map(); let startKey;
  while (true) {
    const page = await api.query.subtensorModule.identitiesV2.entriesPaged({ args: [], pageSize: 1000, startKey });
    for (const [k, v] of page) out.set(k.args[0].toString(), decodeIdentity(v));
    if (page.length < 1000) break;
    startKey = page[page.length - 1][0].toHex();
  }
  return out;
}

/** getSubnetIdentity(netuid): SubnetIdentitiesV3 decoded + name/symbol from DynamicInfo (always present). */
export async function getSubnetIdentity(api, netuid) {
  const [idOpt, dynOpt] = await Promise.all([
    api.query.subtensorModule.subnetIdentitiesV3(netuid),
    api.call.subnetInfoRuntimeApi.getDynamicInfo(netuid),
  ]);
  if (dynOpt.isNone) return null; // subnet does not exist
  const d = dynOpt.unwrap();
  return {
    netuid,
    name: vecU8ToStr(d.subnetName),       // DynamicInfo.subnet_name (Vec<Compact<u8>>)
    symbol: vecU8ToStr(d.tokenSymbol),    // e.g. 'ش' — unicode, not ASCII
    identity: decodeIdentity(idOpt),      // null when the owner never set one (6/142 subnets)
  };
}

/** getOwnerMap(): Map<netuid, owner info> using ONE runtime call (+ identities + conviction checks). */
export async function getOwnerMap(api, { withIdentity = true, withConviction = false } = {}) {
  const dyn = (await api.call.subnetInfoRuntimeApi.getAllDynamicInfo()).filter((o) => o.isSome).map((o) => o.unwrap());
  const rows = dyn.map((d) => ({
    netuid: d.netuid.toNumber(),
    name: vecU8ToStr(d.subnetName),
    symbol: vecU8ToStr(d.tokenSymbol),
    ownerColdkey: d.ownerColdkey.toString(),   // == storage SubnetOwner(netuid) (verified 141/141; netuid 0 = zero account)
    ownerHotkey: d.ownerHotkey.toString(),     // == storage SubnetOwnerHotkey(netuid)
  }));
  // controller coldkey of the owner hotkey (differs from ownerColdkey on a few subnets, e.g. SN4, SN92)
  const ctrl = await api.query.subtensorModule.owner.multi(rows.map((r) => r.ownerHotkey));
  rows.forEach((r, i) => { r.ownerHotkeyController = ctrl[i].toString(); });
  if (withIdentity) {
    const ids = await api.query.subtensorModule.identitiesV2.multi(rows.map((r) => r.ownerColdkey));
    rows.forEach((r, i) => { r.ownerIdentity = decodeIdentity(ids[i]); });
  }
  if (withConviction) { // ownership follows lock conviction (SubnetOwnerChanged event) — flag challengers
    for (let i = 0; i < rows.length; i += 10) {
      const chunk = rows.slice(i, i + 10);
      const mcs = await Promise.all(chunk.map((r) => api.call.stakeInfoRuntimeApi.getMostConvictedHotkeyOnSubnet(r.netuid)));
      chunk.forEach((r, j) => { r.mostConvictedHotkey = mcs[j].isSome ? mcs[j].unwrap().toString() : null; });
    }
    const chall = rows.filter((r) => r.mostConvictedHotkey && r.mostConvictedHotkey !== r.ownerHotkey);
    const cc = await api.query.subtensorModule.owner.multi(chall.map((r) => r.mostConvictedHotkey));
    chall.forEach((r, i) => { r.challengerColdkey = cc[i].toString(); r.ownershipContested = r.challengerColdkey !== r.ownerColdkey; });
  }
  return new Map(rows.map((r) => [r.netuid, r]));
}

/** getColdkeyPortfolio(coldkey): balances + every stake position valued in TAO (spot) + lock availability. */
export async function getColdkeyPortfolio(api, coldkey, { priceMap } = {}) {
  const [acct, positions, avail, prices, ident] = await Promise.all([
    api.query.system.account(coldkey),
    api.call.stakeInfoRuntimeApi.getStakeInfoForColdkey(coldkey),
    api.call.stakeInfoRuntimeApi.getStakeAvailabilityForColdkeys([coldkey], null), // null = all subnets
    priceMap ? Promise.resolve(priceMap) : getPriceMap(api),
    api.query.subtensorModule.identitiesV2(coldkey),
  ]);
  const availByNet = new Map();
  for (const [, m] of avail) for (const [n, s] of m) availByNet.set(n.toNumber(), { total: s.total.toBigInt(), locked: s.locked.toBigInt(), available: s.available.toBigInt() });
  const { free, reserved, frozen } = acct.data;
  const rows = positions.map((p) => {
    const netuid = p.netuid.toNumber();
    const alpha = p.stake.toBigInt();                    // alpha rao (netuid 0: TAO rao)
    const price = prices.get(netuid) ?? 0n;              // rao TAO per 1 alpha
    return {
      netuid, hotkey: p.hotkey.toString(), alphaRao: alpha,
      priceTao: Number(price) / 1e9,
      valueTaoRao: (alpha * price) / RAO,                // spot value, no slippage
      hotkeyLastAlphaDividends: p.emission.toBigInt(),   // NOTE: hotkey-level AlphaDividendsPerSubnet, NOT this position's earnings
      isRegistered: p.isRegistered.isTrue,               // hotkey has a UID on this subnet
    };
  }).filter((r) => r.alphaRao > 0n);
  const totalStakeRao = rows.reduce((a, r) => a + r.valueTaoRao, 0n);
  const freeRao = free.toBigInt(), resRao = reserved.toBigInt(), frzRao = frozen.toBigInt();
  const untouchable = frzRao > resRao ? frzRao - resRao : 0n;   // new Balances logic (flags 0x80..): frozen applies to free+reserved
  return {
    coldkey, identity: decodeIdentity(ident),
    balance: { free: freeRao, reserved: resRao, frozen: frzRao, transferable: freeRao > untouchable ? freeRao - untouchable : 0n },
    positions: rows.sort((a, b) => (b.valueTaoRao > a.valueTaoRao ? 1 : -1)),
    perSubnetAvailability: Object.fromEntries(availByNet),   // {netuid: {total, locked, available}} alpha rao, summed over hotkeys
    totalStakeValueRao: totalStakeRao,
    totalValueRao: totalStakeRao + freeRao + reserved.toBigInt(),
  };
}

/** getTopValidators(netuid, n): one selective-metagraph call (~50-100 ms) + Delegates take multi. */
export async function getTopValidators(api, netuid, n = 10) {
  // field indexes verified: 0 netuid, 52 hotkeys, 53 coldkeys, 54 identities, 56 active, 57 validatorPermit,
  // 60 emission, 61 dividends, 67 alphaStake, 68 taoStake, 69 totalStake
  const sel = await api.call.subnetInfoRuntimeApi.getSelectiveMetagraph(netuid, [0, 52, 53, 54, 56, 57, 60, 61, 67, 68, 69]);
  if (sel.isNone) return [];
  const m = sel.unwrap();
  const hk = m.hotkeys.unwrap(), ck = m.coldkeys.unwrap(), ids = m.identities.unwrap(), permit = m.validatorPermit.unwrap();
  const alpha = m.alphaStake.unwrap(), tao = m.taoStake.unwrap(), tot = m.totalStake.unwrap(), div = m.dividends.unwrap(), em = m.emission.unwrap(), act = m.active.unwrap();
  const rows = hk.map((h, uid) => ({
    uid, hotkey: h.toString(), coldkey: ck[uid].toString(),
    name: ids[uid].isSome ? bytesToStr(ids[uid].unwrap().name) : null,  // IdentitiesV2(coldkey of the UID)
    validatorPermit: permit[uid].isTrue, active: act[uid].isTrue,
    alphaStakeRao: alpha[uid].toBigInt(),   // alpha staked to this hotkey on this subnet
    taoStakeRao: tao[uid].toBigInt(),       // root (TAO) stake of the hotkey
    totalStakeRao: tot[uid].toBigInt(),     // = alphaStake + TaoWeight(0.18) * taoStake  (verified)
    dividendsShare: div[uid].toNumber() / 65535, // PerU16
    lastEpochEmissionRao: em[uid].toBigInt(),
  })).filter((r) => r.validatorPermit).sort((a, b) => (b.totalStakeRao > a.totalStakeRao ? 1 : -1)).slice(0, n);
  const takes = await api.query.subtensorModule.delegates.multi(rows.map((r) => r.hotkey));
  rows.forEach((r, i) => { r.takePct = (takes[i].toNumber() / 65535) * 100; });
  return rows;
}

/** Owner "can they dump?" view for all subnets: owner alpha on own subnet, locked/available, perpetual flag. */
export async function getOwnerFloat(api) {
  const dyn = (await api.call.subnetInfoRuntimeApi.getAllDynamicInfo()).filter((o) => o.isSome).map((o) => o.unwrap()).filter((d) => d.netuid.toNumber() !== 0);
  const owners = dyn.map((d) => ({ netuid: d.netuid.toNumber(), coldkey: d.ownerColdkey.toString(), alphaOut: d.alphaOut.toBigInt(), priceRao: (d.taoIn.toBigInt() * RAO) / (d.alphaIn.toBigInt() || 1n) }));
  const [avail, perp] = await Promise.all([
    api.call.stakeInfoRuntimeApi.getStakeAvailabilityForColdkeys(owners.map((o) => o.coldkey), owners.map((o) => o.netuid)),
    api.query.subtensorModule.decayingLock.multi(owners.map((o) => [o.coldkey, o.netuid])),
  ]);
  const av = new Map(); for (const [c, m] of avail) for (const [n, s] of m) av.set(`${c}|${n}`, s);
  return owners.map((o, i) => {
    const s = av.get(`${o.coldkey}|${o.netuid}`);
    const total = s ? s.total.toBigInt() : 0n, locked = s ? s.locked.toBigInt() : 0n, available = s ? s.available.toBigInt() : 0n;
    return {
      netuid: o.netuid, ownerColdkey: o.coldkey, ownerAlphaRao: total, lockedRao: locked, availableRao: available,
      perpetualLock: perp[i].isSome && perp[i].unwrap().isFalse,   // Some(false) = perpetual; None = decays (UnlockRate)
      pctOfAlphaOut: o.alphaOut ? (Number(total) / Number(o.alphaOut)) * 100 : 0,
      availableValueTaoRaoSpot: (available * o.priceRao) / RAO,
    };
  });
}

export { fixedU64F64, fixedI96F32, bytesToStr, vecU8ToStr };

/**
 * buildHolderIndex(): per-subnet holder ledger, ~35 s on the public endpoint, >=99.9% of TotalAlphaStaked.
 *  1) getDelegates() nominators: exact (hotkey, coldkey, netuid, alpha) for the ~9.5k "delegate" hotkeys (~99% of stake on mature subnets)
 *  2) TotalHotkeyAlpha scan (46k rows): alpha on NON-delegate hotkeys, attributed to Owner(hotkey)
 *     (sample of 40 such hotkeys: each had exactly one staker, == Owner(hotkey)).
 * Returns Map<netuid, Map<coldkey, alphaRao>>. Run in a background job (every 15-60 min), not per request.
 */
export async function buildHolderIndex(api) {
  const at = await api.at(await api.rpc.chain.getFinalizedHead());   // pin one block
  const holders = new Map();
  const add = (n, ck, a) => { if (a === 0n) return; if (!holders.has(n)) holders.set(n, new Map()); const m = holders.get(n); m.set(ck, (m.get(ck) || 0n) + a); };
  const dels = await at.call.delegateInfoRuntimeApi.getDelegates();  // ~10-15 s, ~5.6 MB
  const delSet = new Set();
  for (const d of dels) {
    delSet.add(d.delegateSs58.toString());
    for (const [ck, list] of d.nominators) for (const [n, st] of list) add(n.toNumber(), ck.toString(), st.toBigInt());
  }
  const gap = []; let startKey;
  while (true) {                                                      // ~13 s, 46 pages
    const page = await at.query.subtensorModule.totalHotkeyAlpha.entriesPaged({ args: [], pageSize: 1000, startKey });
    for (const [k, v] of page) { const hk = k.args[0].toString(); const a = v.toBigInt(); if (a > 0n && !delSet.has(hk)) gap.push([hk, k.args[1].toNumber(), a]); }
    if (page.length < 1000) break;
    startKey = page[page.length - 1][0].toHex();
  }
  const uniq = [...new Set(gap.map((g) => g[0]))], ctrl = new Map();
  for (let i = 0; i < uniq.length; i += 1000) {                       // ~7 s for ~30k hotkeys
    const res = await at.query.subtensorModule.owner.multi(uniq.slice(i, i + 1000));
    res.forEach((c, j) => ctrl.set(uniq[i + j], c.toString()));
  }
  for (const [hk, n, a] of gap) add(n, ctrl.get(hk), a);
  return holders;
}

/** Top-N holders of a subnet from a prebuilt index (+ spot TAO value and identity names). */
export function topHolders(holders, netuid, n, { priceRao = 0n, identities = new Map(), ownerColdkey } = {}) {
  const m = holders.get(netuid) || new Map();
  const total = [...m.values()].reduce((a, b) => a + b, 0n);
  return [...m.entries()].sort((a, b) => (b[1] > a[1] ? 1 : -1)).slice(0, n).map(([coldkey, alphaRao], i) => ({
    rank: i + 1, coldkey, name: identities.get(coldkey)?.name || null, isOwner: coldkey === ownerColdkey,
    alphaRao, pctOfStaked: total ? (Number(alphaRao) / Number(total)) * 100 : 0, valueTaoRao: (alphaRao * priceRao) / RAO,
  }));
}

/**
 * Ownership takeover meter. Rule (source + verified on chain at SN74 block 9765393):
 * at each subnet epoch, if subnet age >= 2,629,800 blocks (1y) and the most-convicted hotkey ("king")
 * has conviction > 18% of eligible alpha (SubnetAlphaOut - SubnetProtocolAlpha - AlphaAssets.AlphaBurned)
 * and Owner(king) != SubnetOwner, then SubnetOwner := Owner(king), SubnetOwnerHotkey := king (event SubnetOwnerChanged).
 */
export async function getTakeoverMeter(api, netuid) {
  const sm = api.query.subtensorModule;
  const [ao, pa, burned, reg, ock, ohk, mc, head] = await Promise.all([
    sm.subnetAlphaOut(netuid), sm.subnetProtocolAlpha(netuid), api.query.alphaAssets.alphaBurned(netuid), sm.networkRegisteredAt(netuid),
    sm.subnetOwner(netuid), sm.subnetOwnerHotkey(netuid), api.call.stakeInfoRuntimeApi.getMostConvictedHotkeyOnSubnet(netuid), api.rpc.chain.getHeader(),
  ]);
  let eligible = ao.toBigInt() - pa.toBigInt() - burned.toBigInt();
  if (eligible < 0n) eligible = 0n;                                    // chain uses saturating_sub
  const threshold = (eligible * 18n) / 100n;
  const king = mc.isSome ? mc.unwrap().toString() : null;
  const [kc, oc, kingCtrl] = await Promise.all([
    king ? api.call.stakeInfoRuntimeApi.getHotkeyConviction(king, netuid) : null,
    api.call.stakeInfoRuntimeApi.getHotkeyConviction(ohk.toString(), netuid),
    king ? sm.owner(king) : null,
  ]);
  const conv = (x) => (x ? x.bits.toBigInt() >> 64n : 0n);            // FixedU128 (U64F64) -> alpha rao (integer part)
  return {
    netuid, ownerColdkey: ock.toString(), ownerHotkey: ohk.toString(), ownerHotkeyConvictionRao: conv(oc),
    king, kingController: kingCtrl ? kingCtrl.toString() : null, kingConvictionRao: conv(kc),
    eligibleAlphaRao: eligible, thresholdRao: threshold,
    kingPctOfThreshold: threshold ? (Number(conv(kc)) / Number(threshold)) * 100 : 0,
    ageGateOpen: head.number.toNumber() >= reg.toNumber() + 2_629_800,
    contested: !!kingCtrl && kingCtrl.toString() !== ock.toString(),   // king not controlled by current owner
  };
}
```

Usage, from `c_36_final.mjs` (run on the live chain):
```js
import { ApiPromise, WsProvider } from '@polkadot/api';
import { getOwnerMap, getColdkeyPortfolio, getAllColdkeyIdentities, getPriceMap, buildHolderIndex, topHolders, getTakeoverMeter, toUnits } from './c_lib.mjs';
const api = await ApiPromise.create({ provider: new WsProvider('wss://entrypoint-finney.opentensor.ai:443', 2500, {}, 60000), noInitWarn: true });
const owners = await getOwnerMap(api);                       // 299 ms
const pf = await getColdkeyPortfolio(api, '5FRYKhbmfXPDoHdUUDMx27E3HuMvAzwjzFMMq3rNurUhAyS9'); // 95 ms
const ids = await getAllColdkeyIdentities(api); const prices = await getPriceMap(api);
const idx = await buildHolderIndex(api);                     // ~35 s -> run in a background job
topHolders(idx, 64, 5, { priceRao: prices.get(64), identities: ids, ownerColdkey: owners.get(64).ownerColdkey });
// -> "1. Owner64 [OWNER] 779008α 29.93% ≈40772τ", "2. 5HMtFEQ9 195633α 7.52% ≈10239τ", ...
await getTakeoverMeter(api, 43); // {king:'5CfFz9b4…', contested:true, kingConv:24581α, threshold:306646α, kingPctOfThreshold:8.0, ageGateOpen:true}
await api.disconnect();
```
Sample real outputs:

`getTopValidators(api, 64, 5)` (126 ms):

| uid | name | total | alpha | tao | dividends | take |
|---|---|---|---|---|---|---|
| 252 | tao.bot | 995,495 | 685,620 | 1,721,524 | 28.17% | 0% |
| 1 | Chutes / SN64 Primary Validator | 943,149 | — | — | 26.08% | 0% |
| 59 | Owner64 | 882,238 | — | — | 24.36% | 18% |

`getOwnerFloat` row for SN64: `{ownerAlphaRao: 779007858051629, lockedRao: 729291614800893, availableRao: 49716243250736, perpetualLock: true, pctOfAlphaOut: 21.87, availableValueTaoRaoSpot: 2602056047544}`.

## 11. UNVERIFIED and open items
- The meaning of `getSubnetState.emissionHistory`.
- The conviction formula for decaying locks. The source uses a two-rate gamma formula; read rolled values from the runtime APIs instead of computing it.
- Whether `getColdkeyLock` includes lending buy-long side locks. The source says so; it was not observed.
- The exact cost of a full `AlphaV2` scan for an exact holder ledger. The estimate is 1–3 minutes.
- Who controls `5HMtFEQ9Kw3j4mKyQKX17HutMSB5o1jLWbFMTGgVkzeS8CCx`.
- The ownership rule was read from GitHub `main`, which may differ from the deployed spec 600. Its constants (1 year, 18%, the eligible-alpha formula) were confirmed by the SN74 event (18.0018% at the flip) and by the current state of all subnets.
