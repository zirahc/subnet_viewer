# B: Transaction and event indexing on Bittensor finney (verified on the live chain)

**Verification setup**

- **When and where:** checked on 2026-12-20 against `wss://entrypoint-finney.opentensor.ai:443` (the "entrypoint") and `wss://archive.chain.opentensor.ai:443` (the "archive").
- **Runtime:** `node-subtensor` spec **600**, metadata v16, `@polkadot/api` 17, Node 26.
- **Block windows:**
  - Main sample: 300 finalized blocks, **9,767,839–9,768,138** (about 60 minutes).
  - Rare-event scan: 2,000 earlier blocks, **9,765,839–9,767,838**.
  - Parser runs: the latest 100 and 40 finalized blocks (up to 9,768,228), plus targeted older blocks.
- **Scripts:** every script that was run is in `C:/Users/Administrator/AppData/Local/Temp/2/claude/s/480798674204/scratchpad/probe/b_*.mjs`.
  - Raw sample dump: `b_sample.json`.
  - Scan dump: `b_scan.json`.
  - Parser: `b_parse.mjs`.
- **Labels:** items marked **UNVERIFIED** were not observed or proven on chain.

---

## 0. Key facts for the backend

1. **Index finalized blocks.**
   - Finalized is always best − 2, about 24–26 s after the new head arrives.
   - Block time is 12.000 s (min 11.999, max 12.001 over 300 blocks).
   - A new head arrives 0.5–0.65 s after its `timestamp.set` value.
2. **Cost per block.** One `getBlockHash`, one `getBlock`, `system.events`, plus an `api.at()` runtime-version lookup takes about 230–250 ms.
   - Load: about 390 events per block (max 742) and about 9.8 signed extrinsics per block (max 29).
   - 84.6% of events are `balances.Deposit`/`balances.Withdraw` (99,142 of 117,150), and 82.5% are in the **Initialization** phase. This is emission plumbing and should be ignored.
3. **Phase of trade events.** Across 2,300 blocks, every trade-type event was in the `ApplyExtrinsic` phase. That covers `StakeAdded`, `StakeRemoved`, `StakeMoved`, `StakeTransferred`, `StakeSwapped`, `StakeAndHotkeyTransferred`, `AddStakeBurn`, `AlphaBurned`, `TransactionFeePaidWithAlpha` and limit-order executions. **Zero** fired in Initialization or Finalization.
   - Emissions do **not** emit `StakeAdded`. They emit `AutoStakeAdded`, `IncentiveAlphaEmittedToMiners`, `StakerYieldSample`, `PoolLiquidityTaxed` and similar, all in Initialization.
4. **Coldkey comes from the event, never from the signer.** In the sample, the signer differed from the event coldkey for **28.8%** of `StakeAdded`/`StakeRemoved` events (147 of 511). The causes:
   - a top-level `proxy.proxy` (13.5%);
   - proxies nested inside batches;
   - destination legs of stake transfers;
   - limit-order relayers;
   - EVM: `ethereum.transact` is unsigned, and `evm.call` is signed by the substrate caller.
5. **Amount semantics**, verified to within a few rao against `swapRuntimeApi.simSwap*` at the parent block (section 4.1):
   - `StakeAdded(coldkey, hotkey, tao, alpha, netuid, fee)`:
     - `tao` is the **gross** TAO debited, including the fee. It equals the call's `amount_staked`.
     - `fee` is in **TAO rao**.
     - `alpha` is the alpha credited.
     - TAO that reaches the pool is `tao − fee`.
   - `StakeRemoved(coldkey, hotkey, tao, alpha, netuid, fee)`:
     - `alpha` is the alpha swapped **net of the fee**.
     - `fee` is in **alpha units**.
     - Gross alpha taken from the stake is `alpha + fee`, which equals the call's `amount_unstaked`.
     - `tao` is the TAO credited to the coldkey.
   - **Swap fee:** 33/65535 = 0.0503548%. Storage `swap.feeRate(netuid)` returns 33.
   - **Root (netuid 0):** `tao == alpha`, fee 0, no pool.
   - **Units:** all amounts are u64 with 9 decimals (rao for TAO, alpha-rao for alpha).
   - **Price:** `swapRuntimeApi.currentAlphaPrice(netuid)` returns rao per 1 alpha, so TAO/alpha × 1e9.
6. **Composite operations emit legs** in this order: `StakeRemoved(origin)`, then `StakeAdded(dest)`, then the composite event (`StakeMoved`, `StakeTransferred`, `StakeSwapped` or `StakeAndHotkeyTransferred`).
   - **Same subnet:** the legs are bookkeeping only (fee 0, `tao` = current TAO value). They are **not trades**.
   - **Cross subnet:** a real sell on the origin pool plus a real buy on the destination pool.
7. **Fees paid in alpha.** When the transaction fee is paid in alpha, an extra `StakeRemoved` with `fee = 0` appears.
   - It is the **first** stake event of the extrinsic, followed later by `TransactionFeePaidWithAlpha(who, netuid, alpha_fee, tao_amount)`.
   - It happens before dispatch, so it **survives even when the extrinsic fails**.
8. **MEV shield.** A `mevShield.submitEncrypted` carrier (signer X, nonce n) is followed at the next extrinsic index by X's decrypted normal signed extrinsic (nonce n+1). That inner extrinsic emits the usual events.
   - 130 of 570 carriers (23%) had such an inner transaction, mostly stake operations. The other 440 had none; most of them came from a handful of bot accounts.
   - The stored path (`storeEncrypted`, dispatched in `on_initialize`) was **unused**: `counterForPendingExtrinsics = 0`.
9. **History.** The entrypoint is a load-balanced pool of **pruned** nodes.
   - State (events and `api.at`) is reliable for only about **256 blocks** (about 51 min). Failures appeared from head−264, with sporadic successes as far back as −5,000.
   - From about −50,000 back, even `getBlock` fails, because polkadot.js needs that block's runtime.
   - The **archive** serves every block back to **#1** (2023-03-20, spec 101).
   - `parseBlock` backfill on the archive runs at about **15 blocks/s** at concurrency 4, roughly 8 minutes per day of history.
10. **Runtime upgrades are frequent.** Spec was 502 at −50k blocks (about 1 week), 477 at −500k and 377 at −2M.
    - Decode with `api.at(hash)`.
    - The core stake-event layouts are **unchanged back to spec 377**; only the type names changed (`TaoCurrency` → `TaoBalance`).
    - `lending` events are absent at spec 502 (the pallet is newer). `limitOrders`, `TransactionFeePaidWithAlpha` and `StakeAndHotkeyTransferred` exist at specs 477 and 502 but not at 377.
11. **Large-trade thresholds.** The hour had 271 non-root pool trades: p50 0.29 TAO, p90 15, p95 20, p99 40, max 50.
    - Suggested tiers: ≥10 TAO (about 52/h), ≥25 TAO (about 6/h), ≥50 TAO (about 1/h).
    - Plain TAO transfers: p90 42.5, p99 1,276, max 1,958 TAO.

---

## 1. Event catalog (from metadata at spec 600, script `b_catalog.mjs`)

### 1.1 Types (from `api.registry.lookup`)
| Name | Underlying type | Unit |
|---|---|---|
| `TaoBalance` (`subtensor_runtime_common::currency::TaoBalance`) | u64 | rao (1 TAO = 1e9) |
| `AlphaBalance` | u64 | alpha-rao (9 decimals, verified via the price ratio) |
| `GammaBalance` | u64 | gamma units (scale UNVERIFIED) |
| `NetUid` | u16 | – |
| `AccountId` | AccountId32 | SS58 prefix 42 |
| `Phase` | `{ApplyExtrinsic(u32), Finalization, Initialization}` | – |
| `pallet_limit_orders::OrderType` | enum `LimitBuy`, `TakeProfit`, `StopLoss` | – |
| `pallet_limit_orders::OrderSide` | enum `Buy`, `Sell` | – |
| `LinkedAsset` | enum `Tao`, `Alpha{netuid, hotkey}` | – |

### 1.2 SubtensorModule events relevant to trading (`_` means an unnamed tuple field)
| Event (index) | Fields in order | Semantics |
|---|---|---|
| **StakeAdded** (2) | `_:AccountId coldkey, _:AccountId hotkey, _:TaoBalance tao, _:AlphaBalance alpha, _:NetUid netuid, _:u64 fee` | Buy: `tao` is gross TAO including fee; `fee` is TAO rao; `alpha` is alpha received. Also used as a leg of a composite. |
| **StakeRemoved** (3) | same layout | Sell: `tao` is TAO received; `alpha` is alpha swapped net of fee; `fee` is in **alpha**. Also used as a leg or as the alpha-fee sale. |
| **StakeMoved** (4) | `coldkey, origin_hotkey, origin_netuid, destination_hotkey, destination_netuid, tao:TaoBalance` | `tao` equals the TAO value of the origin leg (`rem.tao`). |
| **StakeTransferred** (92) | `origin_coldkey, destination_coldkey, hotkey, origin_netuid, destination_netuid, tao` | Docs give the parameters in this order. |
| **StakeSwapped** (93) | `coldkey, hotkey, origin_netuid, destination_netuid, tao` | |
| **StakeAndHotkeyTransferred** (143) | named: `origin_coldkey, destination_coldkey, origin_hotkey, destination_hotkey, origin_netuid, destination_netuid, amount:TaoBalance` | |
| AlphaRecycled (97) | `coldkey, hotkey, amount:AlphaBalance, netuid` | Docs: "recycled, reducing AlphaOut". **Not observed** in 2,300 blocks. |
| AlphaBurned (98) | `coldkey, hotkey, amount:AlphaBalance, netuid` | Docs: "burned without reducing AlphaOut". |
| AddStakeBurn (125) | named: `netuid, hotkey, amount:TaoBalance, alpha:AlphaBalance` | Comes after `StakeAdded` and `AlphaBurned` (buy-and-burn). |
| TransactionFeePaidWithAlpha (128) | named: `who, netuid, alpha_fee:AlphaBalance, tao_amount:TaoBalance` | The transaction fee was paid by selling alpha. |
| SubnetOwnerChanged (139) | named: `netuid, old_coldkey, new_coldkey` | Docs: "reassigned by lock conviction". Not observed. |
| SubnetOwnerHotkeySet (95) | `netuid, hotkey` | |
| NetworkAdded (0) | `netuid, u16 (mechid)` | Not observed. |
| NetworkRemoved (1) | `netuid` | Not observed. |
| NetworkRegistrationQueued (141) | `coldkey, hotkey, mechid:u16, identity:Option<SubnetIdentityOfV3>, lock_amount:TaoBalance, median_subnet_alpha_price:U64F64, registration_block:u64` | |
| DissolveNetworkScheduled (81) | `account, netuid, execution_block` | |
| NetworkDissolveCleanupCompleted (126) | `netuid` | |
| **TaoUsdPriceFed** (159) | `price:u64` | USD per TAO × 1e9. Example: 168,192,885,583 is $168.19. Fed by `subtensorModule.feedTaoUsdPrice` from the oracle account `5G1tkR8S…hM24`. Storage: `subtensorModule.taoUsdPrice → {accepted, feed, fedAt}`. 12 feeds per 300 blocks, so about every 25 blocks. |
| AutoStakeAdded (110) | `netuid, destination, hotkey, owner, incentive:AlphaBalance` | Initialization phase, emission. **Its 5th field is not a netuid**; do not match it with a loose `/Stake(Added)$/` regex. |
| RootClaimed (115) | `coldkey, tao` | |
| BasketDeposited (116) | `hotkey, tao, shares` | |
| BasketStakedIn (117) | `hotkey, coldkey, tao, value, shares` | |
| BasketClaimed | `hotkey, coldkey, tao` | |
| BasketSwapped (151) | `hotkey, origin_netuid, destination_netuid, alpha_sold, tao_mid, alpha_bought` | A pool sell plus buy **without** any `StakeAdded`/`StakeRemoved`. |
| GammaMinted (160) | `netuid, coldkey, hotkey, daily_spend_cap:Option, tao, alpha, value, gamma` | A pool buy (TAO buys alpha that is burned) **without** `StakeAdded`. |
| GammaEmissionMinted | `netuid, target, coldkey, hotkey, alpha_sold, tao, alpha, value, gamma` | Initialization phase. |
| StakeLocked (132) / StakeUnlocked (133) | `coldkey, hotkey, netuid, amount:AlphaBalance` | `StakeLocked` was seen in Initialization. |
| PoolLiquidityTaxed (178) | `netuid, start_block, end_block, tao_burned, alpha_burned` | Initialization, at a subnet epoch. |
| ColdkeySwapped (72) | `old_coldkey, new_coldkey` | Useful for wallet tracking. |
| HotkeySwapped (67) | `coldkey, old_hotkey, new_hotkey` | Useful for wallet tracking. |
| AllBalanceUnstakedAndTransferredToNewColdkey (74) | `current_coldkey, new_coldkey, total_balance` | |

### 1.3 Other pallets (events; all amounts are u64 rao or alpha-rao unless noted)

**balances**

All 22 events: `Endowed(account, free_balance)`, `DustLost(account, amount)`, **`Transfer(from, to, amount)`**, `BalanceSet(who, free)`, `Reserved(who, amount)`, `Unreserved(who, amount)`, `ReserveRepatriated(from, to, amount, destination_status)`, `Deposit(who, amount)`, `Withdraw(who, amount)`, `Slashed(who, amount)`, `Minted(who, amount)`, `Burned(who, amount)`, `Suspended(who, amount)`, `Restored(who, amount)`, `Upgraded(who)`, `Issued(amount)`, `Rescinded(amount)`, `Locked(who, amount)`, `Unlocked(who, amount)`, `Frozen(who, amount)`, `Thawed(who, amount)`, `TotalIssuanceForced(old, new)`.

**swap**

- Only one event: `FeeRateSet(netuid, rate:u16)`, not observed.
- tx: `setFeeRate`, `toggleUserLiquidity`, `addLiquidity(hotkey, netuid, tick_low, tick_high, liquidity)`, `removeLiquidity(hotkey, netuid, position_id)`, `modifyPosition`, `disableLp`.
- Storage: `feeRate`, `swapBalancer`, `palSwapInitialized`, `balancerTaoReservoir`, `balancerAlphaReservoir`, `scrapReservoirAlpha`, …

**alphaAssets**

- **No events and no extrinsics.**
- Storage only: `totalAlphaIssuance(NetUid)`, `alphaBurned(NetUid)` and `alphaRecycled(NetUid)`, each returning AlphaBalance (per-subnet cumulative totals).

**limitOrders**

- Events:
  - `OrderExecuted(order_id:H256, signer, netuid, order_type:OrderType, amount_in:u64, amount_out:u64)`
  - `OrderSkipped(order_id, reason:DispatchError)`
  - `OrderCancelled(order_id, signer)`
  - `GroupExecutionSummary(netuid, net_side:OrderSide, net_amount:u64, actual_out:u64, executed_count:u32)`
  - `LimitOrdersPalletStatusChanged(enabled)`
  - `LinkedOutputRecorded(order_id, signer, asset:LinkedAsset, total:u64, expires_at:u64)`
  - `LinkedOutputConsumed(provider:H256, consumer:H256, amount, undrawn)`
  - `LinkedOutputPruned(order_id, total)`
  - `OrderApproved(order_id, signer, nonce)`
- tx: `executeOrders(orders, should_fail)`, `executeBatchedOrders(netuid, orders)`, `cancelOrder(order)`, `setPalletStatus`, `pruneLinkedOutput`, `authorizeOrder`.
- Order V1 fields: `signer, hotkey, netuid, orderType, amount, limitPrice, expiry(ms), feeRate:Perbill, feeRecipient, relayer:Option<Vec<AccountId>>, maxSlippage:Option<Perbill>, chainId(964), partialFillsEnabled`.
- Order V2 adds `amount:OrderAmount` and `hasLinkedOrder`, plus a `VersionedOrder::Authorized{nonce, terms}` variant.

**lending**

The pallet appeared after spec 502.

- Positions and charges:
  - `PositionOpened(who, netuid, q, proceeds, collateral)`: a short; `q` alpha is minted and sold for `proceeds` TAO.
  - `PositionClosed(who, netuid, alpha, cost, refund)`
  - `InterestCharged(who, netuid, tao, rate_bps:u32)`
  - `ShortDefaulted(who, netuid, alpha_bought, tao_spent, tao_to_pool, residual_alpha, residual_burned)`
  - `ShortExpired(who, netuid, alpha_bought, tao_spent, refund)`
  - `ShortLifted(who, netuid, lifted_tao, lifted_alpha)`
  - `ShortLiftReturned(who, netuid, lifted_tao, alpha_returned)`
  - `ShortSqueezeBurned(who, netuid, tao)`
- Long positions:
  - `BuyLongOpened(who, netuid, lifted_tao, lifted_alpha, collateral_locked, alpha_bought)`
  - `BuyLongClosed(who, netuid, lifted_tao, alpha_sold, collateral_returned, interest_burned)`
  - `LongOpened(who, netuid, lifted_tao, lifted_alpha, collateral)`
  - `LongClosed(who, netuid, lifted_tao, lifted_alpha, interest_burned, collateral_returned)`
  - `LongInterestCharged(who, netuid, burned, alpha_sold, rate_bps)`
  - `Long…`/`BuyLong…` `Defaulted` and `Expired(who, netuid, lifted_tao, lifted_alpha, alpha_kept, alpha_refunded, tao_burned)`
- Settlement and housekeeping:
  - `ShortSettledOnDissolution` and `LongSettledOnDissolution(who, netuid, price, paid, refund)`
  - `PositionRekeyed(old, new, netuid)`
  - `ShortRootCollateralLocked`, `ShortRootCollateralDrawn` and `ShortRootCollateralReleased(who, netuid, hotkey, amount)`
  - `CollateralReturnedToOwnerHotkey`, `CollateralReturnRefused`
  - Admin events: `*Set`.
- tx: `openShort(netuid, q, collateral, min_tao_out)`, `closeShort(netuid, max_tao_in)`, `openLong(netuid, lifted_tao, collateral_alpha, hotkey)`, `closeLong(netuid)`, `openBuyLong(netuid, lifted_tao, collateral_alpha, hotkey, min_alpha_out)`, `closeBuyLong(netuid)`, `openShortWithRootStake(netuid, q, collateral, min_tao_out, hotkey)`.

**mevShield**

- Events: `EncryptedSubmitted(id:Hash, who)`, `ExtrinsicStored(index:u32, who)`, `ExtrinsicDecodeFailed(index)`, `ExtrinsicDispatchFailed(index, error)`, `ExtrinsicDispatched(index)`, `ExtrinsicExpired(index)`, `ExtrinsicPostponed(index)`, `ExtrinsicWeightExceeded(index)`, and four admin setter events.
- tx: `announceNextKey(enc_key)` (one per block, unsigned), `submitEncrypted(ciphertext)`, `storeEncrypted(encrypted_call)`.
- Runtime API `shieldApi`: `tryDecodeShieldedTx`, `isShieldedUsingCurrentKey`, `tryUnshieldTx`, `carrierDispatched`.

**crowdloan**

`Created(crowdloan_id, creator, end, cap)`, `Contributed(crowdloan_id, contributor, amount)`, `Withdrew(crowdloan_id, contributor, amount)`, `PartiallyRefunded(id)`, `AllRefunded(id)`, `Finalized(id)`, `Dissolved(id)`, `MinContributionUpdated(id, new_min_contribution)`, `EndUpdated(id, new_end)`, `CapUpdated(id, new_cap)`, `MaxContributionUpdated(id, Option)`.

**proxy**

- Events: `ProxyExecuted(result)`, `PureCreated(pure, who, proxy_type, disambiguation_index)`, `PureKilled(pure, spawner, proxy_type, disambiguation_index)`, `Announced(real, proxy, call_hash)`, `ProxyAdded(delegator, delegatee, proxy_type, delay)`, `ProxyRemoved(…)`, `DepositPoked(who, kind, old_deposit, new_deposit)`, `RealPaysFeeSet(real, delegate, pays_fee)`.
- Proxy types seen in use: `Staking`, `Lending`, `BasketTrading`.

**hashedAccounts**

`Registered(account, sponsor, deposit)`, `RegisteredMlDsa(account, sponsor, deposit)`, `DerivedProtected(account, sponsor, deposit)`. These have no docs; never observed.

**utility**

- The pallet **exists**. `api.tx.utility` offers `batch`, `batchAll`, `forceBatch`, `asDerivative`, `withWeight`, `dispatchAs`, `ifElse`, `dispatchAsFallible`, `asProtectedDerivative`, `asSafeDerivative`.
- Events: `BatchInterrupted(index:u32, error)`, `BatchCompleted`, `BatchCompletedWithErrors`, `ItemCompleted`, `ItemFailed(error)`, `DispatchedAs(result)`, `IfElseMainSuccess`, `IfElseFallbackCalled(main_error)`.

**Others**

- multisig: `NewMultisig`, `MultisigApproval`, `MultisigExecuted(approving, timepoint, multisig, call_hash, result)`, `MultisigCancelled`, `DepositPoked`. tx `asMulti` and `asMultiThreshold1`, plus `*Safe` variants.
- transactionPayment: `TransactionFeePaid(who, actual_fee, tip)`.
- system: `ExtrinsicSuccess(dispatch_info)`, `ExtrinsicFailed(dispatch_error, dispatch_info)`, `NewAccount`, `KilledAccount`, `Remarked(sender, hash)`.

### 1.4 Stake-related extrinsics (`api.tx.subtensorModule`, argument order)

**Plain stake and unstake**

- `addStake(hotkey, netuid, amount_staked:TaoBalance)`
- `addStakeLimit(hotkey, netuid, amount_staked, limit_price:TaoBalance, allow_partial)`
- `removeStake(hotkey, netuid, amount_unstaked:AlphaBalance)`
- `removeStakeLimit(hotkey, netuid, amount_unstaked, limit_price, allow_partial)`
- `removeStakeFullLimit(hotkey, netuid, limit_price:Option)`
- `unstakeAll(hotkey)`
- `unstakeAllAlpha(hotkey)`

**Move, swap and transfer**

- `moveStake(origin_hotkey, destination_hotkey, origin_netuid, destination_netuid, alpha_amount)`
- `moveStakeLimit(…, limit_price, allow_partial)`
- `swapStake(hotkey, origin_netuid, destination_netuid, alpha_amount)`
- `swapStakeLimit(…, limit_price, allow_partial)`
- `transferStake(destination_coldkey, hotkey, origin_netuid, destination_netuid, alpha_amount)`
- `transferStakeAndHotkey(destination_coldkey, origin_hotkey, destination_hotkey, origin_netuid, destination_netuid, alpha_amount)`

**Burn, recycle and locking**

- `recycleAlpha(hotkey, amount, netuid)`
- `burnAlpha(hotkey, amount, netuid)`
- `addStakeBurn(hotkey, netuid, amount:TaoBalance, limit:Option)`
- `addStakeAndLock(hotkey, netuid, amount_staked, limit_price:Option, allow_partial)`
- `lockStake(hotkey, netuid, amount)`

**Baskets, claims and gamma**

- `stakeIntoBasket(hotkey, amount_staked)`
- `swapBasket(hotkey, origin_netuid, destination_netuid, amount, min_amount_out)`
- `swapBasketMany`
- `claimRoot(subnets)`
- `claimRootWithHotkey(hotkey)`
- `mintGamma(hotkey, netuid, amount, min_amount_out, daily_spend_cap)`
- `mintGammaWithStake`

**Registration**

- `registerLimit(netuid, hotkey, limit_price)`
- `burnedRegister(netuid, hotkey)`

---

## 2. Sample of 300 finalized blocks (9,767,839–9,768,138; `b_sample.mjs`, `b_analyze.mjs`, `b_map.mjs`)

Fetching took 31 s at concurrency 4. Five blocks between head−284 and head−264 failed on the entrypoint with "State already discarded" and were served by the archive.

### 2.1 Event counts by `section.method`, with phase breakdown
```
balances.Deposit                      55555 {"Initialization":54300,"ApplyExtrinsic":1255}
balances.Withdraw                     43587 {"Initialization":42312,"ApplyExtrinsic":1275}
system.ExtrinsicSuccess                4803 {"ApplyExtrinsic":4803}
transactionPayment.TransactionFeePaid  2938 {"ApplyExtrinsic":2938}
balances.Transfer                      1819 {"ApplyExtrinsic":1783,"Initialization":36}
subtensorModule.WeightsSet             1251 {"ApplyExtrinsic":347,"Initialization":904}
drand.NewPulse                         1200
subtensorModule.TimelockedWeightsRevealed 904 {"Initialization":904}
subtensorModule.TimelockedWeightsCommitted 815
mevShield.EncryptedSubmitted            570
subtensorModule.AutoStakeAdded          566 {"Initialization":566}
commitments.Commitment                  562
balances.Issued                         300 {"Initialization":300}
subtensorModule.StakeRemoved            292 {"ApplyExtrinsic":292}
proxy.ProxyExecuted                     257
utility.ItemCompleted                   246
subtensorModule.StakeAdded              219 {"ApplyExtrinsic":219}
subtensorModule.IncentiveAlphaEmittedToMiners 142 {"Initialization":142}
subtensorModule.PoolLiquidityTaxed      133 {"Initialization":133}
subtensorModule.StakerYieldSample       130 {"Initialization":130}
utility.BatchCompleted                   97
evm.Log 93 | subtensorModule.BasketDeposited 92 {"Initialization":84,"ApplyExtrinsic":8} | ethereum.Executed 70
subtensorModule.StakeMoved               54 | RAORecycledForRegistrationSet 44 | NeuronRegistered 44
subtensorModule.StakeTransferred         39 | system.Remarked 29 | subtensorModule.StakeSwapped 26
subtensorModule.AlphaBurned              25 | subtensorModule.AddStakeBurn 20 | balances.Endowed 18
subtensorModule.BasketClaimed 14 | lending.InterestCharged 13 {"Initialization":11,"ApplyExtrinsic":2}
subtensorModule.TaoUsdPriceFed 12 | GammaEmissionMinted 12 (Init) | StakeLocked 10 (Init) | RootClaimed 9
subtensorModule.TransactionFeePaidWithAlpha 6 | StakeAndHotkeyTransferred 6 | system.ExtrinsicFailed 5
subtensorModule.GammaSpent 5 | GammaMinted 2 | lending.PositionOpened 1 | PositionClosed 1 | ShortLifted 1 ...
(Finalization phase: 0 events.)
```
The scan of 2,000 earlier blocks added these rare events:

- **Seen:** `limitOrders.OrderExecuted` ×1, `limitOrders.OrderCancelled` ×1, `BasketSwapped` ×12, `StakeAndHotkeyTransferred` ×100, `GammaMinted` ×29, `TransactionFeePaidWithAlpha` ×38, `utility.BatchInterrupted` ×2, `system.ExtrinsicFailed` ×105, and `lending.*` (`PositionOpened` ×9, `PositionClosed` ×11, `ShortSqueezeBurned` ×1).
- **Not seen in either window (2,300 blocks):**
  - `AlphaRecycled`
  - `swap.*`
  - `SubnetOwnerChanged`
  - `NetworkAdded` and `NetworkRemoved`
  - the stored-extrinsic mevShield events (`ExtrinsicStored` and `ExtrinsicDispatched`)
  - `crowdloan.*`
  - `hashedAccounts.*`
  - `limitOrders.GroupExecutionSummary`

### 2.2 Top-level calls in the 300-block sample
```
drand.writePulse 1200 | commitTimelockedMechanismWeights 781 | mevShield.submitEncrypted 570 | commitments.setCommitment 418
timestamp.set 300 | mevShield.announceNextKey 300 | setMechanismWeights 260 | proxy.proxy 213 | balances.transferKeepAlive 127
setWeights 81 | utility.batchAll 79 | ethereum.transact 70 | balances.transferAllowDeath 49 | removeStakeLimit 48
transferStake 35 | removeStakeFullLimit 31 | removeStake 31 | system.remark 30 | burnedRegister 23 | registerLimit 20
addStakeLimit 16 | utility.forceBatch 13 | feedTaoUsdPrice 12 | claimRootWithHotkey 8 | addStake 5 | burnAlpha 5 | moveStake 4 ...
wrapper > leaf: batchAll>moveStake 40, batchAll>addStakeLimit 23, batchAll>addStakeBurn 20, proxy>removeStakeLimit 18,
 batchAll>swapStakeLimit 14, proxy>addStake 13, forceBatch>setChildren 13, proxy>removeStakeFullLimit 9, proxy>addStakeLimit 7,
 proxy>swapStakeLimit 6, proxy>lending.openShort 1, proxy>lending.closeShort 1, multisig.asMulti>balances.transferKeepAlive 2 ...
 nested: proxy.proxy > utility.forceBatch > proxy.proxy > {removeStakeLimit, swapStakeLimit} (seen)
```

### 2.3 Which call produced each event (`event.phase.asApplyExtrinsic` gives the extrinsic index)
- **StakeAdded** (219), from:
  - `transferStake` 35 (destination leg) and `batchAll>moveStake` 33 (destination leg)
  - `batchAll>addStakeBurn` 20, `addStakeLimit` 16, `batchAll>addStakeLimit` 14+5+2+1, `proxy>addStake` 13, `proxy>addStakeLimit` 7
  - swap legs: `batchAll>swapStakeLimit` 7+6, `proxy>…swapStakeLimit` 6, `swapStakeLimit` 1, `proxy>swapStake` 1
  - `addStake` 5, `moveStake` 4, `evm.call` 4, `forceBatch>addStakeLimit`/`addStake` 4+3, `transferStakeAndHotkey` legs 2+3+2, `contracts.call` 1
  - Never from Initialization.
- **StakeRemoved** (292), from:
  - `removeStakeLimit` 51, `transferStake` 37 (origin leg plus alpha-fee sales), `batchAll>moveStake` 33, `removeStake` 31, `removeStakeFullLimit` 30
  - `proxy>removeStakeLimit` 17, `proxy>removeStakeFullLimit` 9, `unstakeAll` 3
  - swap legs, `evm.call` 4, `ethereum.transact` 1, `contracts.call` 1, and others.
- **StakeMoved**: `batchAll>moveStake`, `moveStake`, `proxy>moveStake`, `moveStakeLimit`, `forceBatch>moveStake(Limit)`.
- **StakeTransferred**: `transferStake` 35, `batchAll>…transferStake` 3, `contracts.call` 1.
- **StakeSwapped**: `batchAll>swapStakeLimit`, `proxy>…>swapStakeLimit`, `evm.call` 4, `swapStake`.
- **StakeAndHotkeyTransferred**: `transferStakeAndHotkey` (direct or in `batchAll`).
- **AlphaBurned**: `batchAll>addStakeBurn` 20, `burnAlpha` 5.
- **AddStakeBurn**: `batchAll>addStakeBurn` 20.
  - Remarks such as `carbon.fee.v2|116|…` show these are app fee payments by buy-and-burn on subnet 116, not necessarily owner buybacks.
- **TransactionFeePaidWithAlpha**: `removeStakeLimit`, `transferStake`, `moveStake`.
- **limitOrders.OrderExecuted**: a `limitOrders.executeOrders` extrinsic signed by a **relayer** listed in `order.relayer`.
- **lending.PositionOpened** and **lending.PositionClosed**: `proxy(Lending)>lending.openShort` and `lending.closeShort`.
- **lending.InterestCharged**: Initialization 11, or inside `closeShort`.
- **mevShield carriers**: each emits only `Withdraw, EncryptedSubmitted, Deposit, TransactionFeePaid, ExtrinsicSuccess` (all 570).
- **balances.Transfer** (1,819 events in 300 blocks), by origin:
  - `claimRootWithHotkey`: 742 + 108 (root-claim payouts out of modl accounts)
  - `balances.transfer*`: 185 (including batches)
  - stake, limit-order, lending, registration and EVM plumbing: about 750
  - Initialization: 36 (fee moves from modl pool accounts)

---

## 3. Decoded examples (raw = `event.data.toPrimitive()`, human = `toHuman()`)

Addresses are abbreviated as `first6…last4`.

**StakeAdded** #1: block 9767839, event 377, ext 17 (`0x62fd10aa…c605`). Signer `5DtVdS…mLtV` (proxy), call `proxy.proxy(real=5HeRAW…VDxV, Staking) > addStake(hotkey 5GKH9F…rP1, netuid 135, amount_staked 10000000000)`.
```
raw  : ["5HeRAW…VDxV","5GKH9F…rP1",10000000000,302670504589,135,5035477]
human: ["5HeRAW…VDxV","5GKH9F…rP1","10,000,000,000","302,670,504,589","135","5,035,477"]
siblings: balances.Transfer(coldkey -> subnet135 pool 5EYCAe5jLQhn…mEgDM, 10000000000)
          balances.Transfer(pool -> 5HE6AZ…MJTr, 5035477)   # swap fee leaves the pool (per-block recipient)
          StakeAdded ... proxy.ProxyExecuted, Deposit, TransactionFeePaid, ExtrinsicSuccess
```
**StakeAdded** #2: block 9767839, event 403, ext 22. Raw `["5HeRAW…","5GKH9F…",5000000000,149933485165,135,2517738]`. Call `proxy.proxy > addStake(…, 5000000000)`.

**StakeRemoved** #1: block 9767839, event 353, ext 11 (`0x734e143e…cdcd`). Signer is the coldkey `5FnLiU…SQbPw`, nonce 330. This is the decrypted shielded transaction; the carrier is ext 10 with nonce 329. Call `removeStakeLimit(hotkey 5Evj9A…GfV, netuid 5, amount_unstaked 5460000000, limit_price 11358781, allow_partial false)`.
```
raw  : ["5FnLiU…bPw","5Evj9A…GfV",62614168,5457250630,5,2749370]   # 5457250630 + 2749370 = 5460000000 = amount_unstaked
human: ["5FnLiU…bPw","5Evj9A…GfV","62,614,168","5,457,250,630","5","2,749,370"]
siblings: balances.Transfer(pool5 -> coldkey, 62614168); balances.Transfer(pool5 -> 5HE6AZ…, 31545)
```
**StakeRemoved** #2: block 9767839, event 442, ext 28. Call `proxy.proxy > removeStakeFullLimit(hotkey 5GKH9F…, 135, limit_price 3282)`. Raw `["5CXL3M…whK","5GKH9F…",14984966202,438663283000,135,220999180]`.

**StakeMoved** #1 (same subnet, so bookkeeping): block 9767840, ext 22, `moveStake(origin 5CwL7e…, dest 5G6zE4…, 2→2, alpha 5449269750)`.
```
#412 StakeRemoved [ck,5CwL7e…,388380,134190313,2,0]      # alpha-fee sale (matches TransactionFeePaidWithAlpha)
#414 StakeRemoved [ck,5CwL7e…,15771575,5449269750,2,0]   # leg (fee 0)
#415 StakeAdded   [ck,5G6zE4…,15771575,5449269750,2,0]   # leg (fee 0)
#416 StakeMoved   raw ["5Gbts8…Lm8Q","5CwL7e…sjqb",2,"5G6zE4…3qBC",2,15771575]
#417 TransactionFeePaidWithAlpha ["5Gbts8…",2,134190313,388380]
```
**StakeMoved** #2 (cross subnet, so a real trade): block 9767870, ext 9, `moveStakeLimit(0→53, alpha 20e9)`.
```
#381 StakeRemoved [ck,oh,20000000000,20000000000,0,0]        # root 1:1, fee 0
#384 StakeAdded   [ck,dh,20000000000,720648937336,53,10070954]  # buy leg pays the TAO fee
#385 StakeMoved raw ["5DmiNW…Cj64h","5G9hfk…wrc5",0,"5GTWwu…ySXP",53,20000000000]
```
**StakeTransferred** #1: block 9767846, event 373, `transferStake(dest 5FqACM…, hotkey 5G6zE4…, 2→2, alpha 5296244445)`. Raw `["5Gbts8…","5FqACM…sThe","5G6zE4…",2,2,15328679]`. The legs `StakeRemoved(origin ck)` and `StakeAdded(dest ck)` both have `[15328679, 5296244445, 2, 0]`, plus an alpha-fee sale.

**StakeTransferred** #2: block 9767847, event 359. Raw `["5Haoap…CTNP","5H1cC3…wuZL","5HmBXd…2fY",68,68,660468534]` (alpha 50,220,000,000).

**StakeSwapped** #1 and #2: block 9767844, ext 8, `proxy.proxy > utility.forceBatch > [proxy.proxy > removeStakeLimit ×2, proxy.proxy > swapStakeLimit ×N]`.
```
#358 StakeRemoved [ck,hk,35593073,726106018,4,365813]   (sell leg, alpha fee)
#361 StakeAdded   [ck,hk,35593073,10495968962,94,0]     (buy leg, fee 0)
#362 StakeSwapped raw ["5EqF7e…tA7T","5Ckaof…uUes",4,94,35593073]
#371 StakeSwapped raw ["5EqF7e…","5Ckaof…",56,3,115737031]
```
**StakeAndHotkeyTransferred**: block 9767861, event 376.
- raw: `["5HKbLi…ToFk","5EL1nN…sba3","5HH8z1…ZoA","5DLQGc…RZJV",64,64,165552777]`
- human: `{"originColdkey":…,"destinationColdkey":…,"originHotkey":…,"destinationHotkey":…,"originNetuid":"64","destinationNetuid":"64","amount":"165,552,777"}`

**balances.Transfer** #1: block 9767843, event 377, `transferKeepAlive`. Raw `["5GBc87…pSjx","5E6rc3…mRKd",71064000]`; human `{"from":…,"to":…,"amount":"71,064,000"}`.

**balances.Transfer** #2: block 9767850, event 384. Raw `["5GjuFY…Ld5P","5Fb3gV…a8mF",115610000000]` (115.61 TAO, to a new account, preceded by `NewAccount` and `Endowed`).

**AddStakeBurn**: block 9767862, event 417, `utility.batchAll[addStakeBurn(hotkey 5E1oyP…, 116, 12500000, limit None), system.remarkWithEvent]`.
```
#415 StakeAdded  [5E1oyP…,5E1oyP…,12500000,908977990,116,6294]
#416 AlphaBurned [5E1oyP…,5E1oyP…,908977990,116]        # (in block 9768169 AlphaBurned was 1 rao LESS than bought alpha)
#417 AddStakeBurn raw [116,"5E1oyP…GkTy",12500000,908977990]  human {"netuid":"116","hotkey":…,"amount":"12,500,000","alpha":"908,977,990"}
```
**AlphaBurned** via `burnAlpha`: block 9767891, event 371. Raw `["5Ejfvk…7jc5","5FeNwZ…UZmo",29496794581,8]`. No pool interaction.

**limitOrders.OrderExecuted**: block 9766435, ext 13 (`0xaedf45d0…80cf`). Signer is the **relayer** `5C54d4…XyXD3`; call `limitOrders.executeOrders([{order:{v1:{signer 5CQBKc…, hotkey 5E4z3h…, netuid 53, TakeProfit, amount 184497482365, limitPrice 27397434, expiry 1797817980000, feeRate 1500000 (0.15%), feeRecipient 5Dc5eU…, relayer [...], maxSlippage 20000000, chainId 964}}, signature …}], should_fail false)`.
```
#396 balances.Transfer(pool53 -> 5CQBKc…, 5088885199)
#398 StakeRemoved ["5CQBKc…","5E4z3h…",5088885199,184404579078,53,92903287]   # coldkey = ORDER signer
#399 balances.Transfer(5CQBKc… -> feeRecipient 5Dc5eU…, 7633327)              # 0.15% order fee
#400 OrderExecuted raw ["0xa60d9917…3583","5CQBKc…jMQ4",53,"TakeProfit",184497482365,5081251872]
      human {"orderId":"0xa60d…","signer":"5CQBKc…","netuid":"53","orderType":"TakeProfit","amountIn":"184,497,482,365","amountOut":"5,081,251,872"}
```
The amounts check out: `amount_in` = `StakeRemoved.alpha + fee` (184,404,579,078 + 92,903,287), and `amount_out` = `StakeRemoved.tao` − the 0.15% order fee (5,088,885,199 − 7,633,327).

**limitOrders.OrderCancelled**: block 9766010, event 334. Raw `["0x47d529ab…c4d997","5EvH1Y…gDku"]`. Call `utility.batchAll[limitOrders.cancelOrder({v1:{…, netuid 41, StopLoss, amount 1540818617936, limitPrice 6500000, …}}), system.remark]`.

**lending.PositionOpened**: block 9767913, ext 15, `proxy(Lending) > lending.openShort(116, q 741026376965, collateral 32795137230, min_tao_out 0)`.
```
#400 lending.ShortLifted ["5CXL3M…",116,10000006108,741026376965]
#401 lending.PositionOpened raw ["5CXL3M…whK",116,741026376965,9957655892,32795137230]
      human {"who":…,"netuid":"116","q":"741,026,376,965","proceeds":"9,957,655,892","collateral":"32,795,137,230"}
```
**lending.PositionClosed**: block 9767969, event 365. Raw `["5CXL3M…",116,741026376965,9783093060,32775535313]`; human `{alpha, cost, refund}`. Inside it: `InterestCharged ×2 [who,116,306675,14161]`, `ShortLiftReturned`.

**lending.InterestCharged** (Initialization): block 9767862, event 341. Raw `["5E7LPr…AgtY",116,431365,13303]`; human `{"who":…,"netuid":"116","tao":"431,365","rateBps":"13,303"}`.

**TransactionFeePaidWithAlpha**:
- Block 9767840, event 417: `["5Gbts8…",2,134190313,388380]`.
- Block 9767846, event 374: `["5Gbts8…",2,139113875,402630]`.

**mevShield.EncryptedSubmitted**: block 9767839, event 346. Raw `["0x380fb76a…361c","5FnLiU…bPw"]`. The call is `submitEncrypted(<1306-byte ciphertext>)`. The next extrinsic, ext 11, is the decrypted `removeStakeLimit` (StakeRemoved #1 above).

**TaoUsdPriceFed**: block 9767860, event 367. Raw `[168192885583]`, call `subtensorModule.feedTaoUsdPrice`, signer the oracle `5G1tkR…hM24`.

**BasketSwapped**: block 9766560, ext 8, `proxy(BasketTrading) > swapBasket(5GTWwu…, 107→0, 959383039452, min 19973884279)`. Raw `["5GTWwu…",107,0,959383039452,20278106498,20278106498]`. It has **no** `StakeRemoved`/`StakeAdded`, only pool→pool `balances.Transfer`s.

**GammaMinted**: block 9765876, event 343, `mintGamma(hotkey, 64, 99223650, …)`. Raw `[64,"5GX1BN…",…,null,99223650,1840269148,98952759,17100408883]`. Preceded by `Transfer(coldkey → pool64, 99223650)` and `Transfer(pool → fee recipient, 49963)`. It has **no** `StakeAdded`.

**Rare or absent:** `AlphaRecycled`, `swap.FeeRateSet`, any `alphaAssets` event (the pallet has none), `SubnetOwnerChanged`, `NetworkAdded`, `NetworkRemoved`, `GroupExecutionSummary`. None appeared in 2,300 blocks; their layouts above come from metadata only.

---

## 4. Verified semantics

### 4.1 Amounts versus the runtime swap simulator (`b_verify.mjs`)
Method: for each pick, take the first `StakeAdded`/`StakeRemoved` with `fee > 0` on its netuid in its block, then call `api.at(parentHash).call.swapRuntimeApi.*`. `SimSwapResult` is `{taoAmount, alphaAmount, taoFee, alphaFee, taoSlippage, alphaSlippage}` (all u64).
```
StakeAdded  netuid 23: tao 250000000 alpha 73954792183 fee 125886 | simSwapTaoForAlpha(23, tao) -> taoAmount 249874114 (= tao-fee), alphaAmount 73954792183 (EXACT), taoFee 125886 (EXACT); spot 3378614 rao/alpha; (tao-fee)/alpha = 0.0033787
StakeAdded  netuid 50: tao 30000000000 alpha 6689839033788 fee 15106431 | sim alpha 6689839077895 (Δ 6.6e-9 rel.), taoFee EXACT
StakeAdded  netuid 116 / 107 / 50: same pattern; fee/tao = 0.000503544..548 every time
StakeRemoved netuid 79: tao 6423389 alpha 2408786450 fee 1213550 | simSwapAlphaForTao(79, alpha+fee) -> taoAmount 6423389 (EXACT), alphaAmount 2408786450 (EXACT), alphaFee 1213550 (EXACT)
StakeRemoved netuid 1 / 97 / 8 / 50: tao matches within 1–13 rao; alpha and alphaFee EXACT; fee/(alpha+fee) = 0.000503548
```
These checks establish:

- In `StakeAdded`, the 3rd field is TAO gross including the fee, the 4th is alpha out, and the 6th is the TAO fee.
- In `StakeRemoved`, the 3rd field is TAO out, the 4th is alpha net of fee, and the 6th is the alpha fee.
- Alpha uses 9 decimals: the TAO/alpha ratio equals `currentAlphaPrice/1e9`.
- Root (netuid 0) gives `tao == alpha` with fee 0 (for example `StakeRemoved[…,20000000000,20000000000,0,0]`).

The working snippet that was run:
```js
const a = await api.at(parentHash);                        // state BEFORE the block
const price = (await a.call.swapRuntimeApi.currentAlphaPrice(netuid)).toBigInt();   // rao per 1 alpha
const buy  = (await a.call.swapRuntimeApi.simSwapTaoForAlpha(netuid, tao)).toJSON();             // {taoAmount, alphaAmount, taoFee, ...}
const sell = (await a.call.swapRuntimeApi.simSwapAlphaForTao(netuid, BigInt(alpha) + BigInt(fee))).toJSON();
```

### 4.2 Event sequences within one extrinsic (verified)
| Call | Events, in order |
|---|---|
| `addStake` or `addStakeLimit` | `Transfer(coldkey→pool, tao)`, `Transfer(pool→feeRecipient, fee)`, `StakeAdded` |
| `removeStake*`, `unstakeAll` | `Transfer(pool→coldkey, tao)`, `Transfer(pool→feeRecipient, feeInTao)`, `StakeRemoved`. `unstakeAll` emits one `StakeRemoved` per subnet. |
| `moveStake` or `transferStake`, same netuid | [alpha-fee `StakeRemoved`], `StakeRemoved(leg, fee 0)`, `StakeAdded(leg, fee 0)`, composite event, [`TransactionFeePaidWithAlpha`]. No pool transfers. |
| `moveStake`, `swapStake` or `transferStake`, different netuid | `StakeRemoved(origin, real sell, alpha fee)`, `Transfer`s, `StakeAdded(dest, real buy)`, composite event. The fee is charged once: alpha on the sell leg, or TAO on the buy leg when the origin is root. |
| `transferStakeAndHotkey` | `StakeRemoved(origin ck/hk)`, `StakeAdded(dest ck/hk)`, `StakeAndHotkeyTransferred` |
| `addStakeBurn` | `StakeAdded`, `AlphaBurned` (can be 1 rao less), `AddStakeBurn` |
| `burnAlpha` | `AlphaBurned` only |
| `limitOrders.executeOrders` | normal `StakeRemoved` (or `StakeAdded` for a buy, UNVERIFIED) for the **order signer**, `Transfer(owner→feeRecipient)`, `OrderExecuted` |
| `swapBasket` | `Transfer`s pool→pool, then `BasketSwapped` |
| `mintGamma` | `Transfer`s, then `GammaMinted` |
| `lending.openShort` | `Transfer`s, `ShortLifted`, `PositionOpened` |

### 4.3 Fees and `balances.Transfer`
- **Pool accounts.** Subnet pools are PalletId accounts `b"modl" + b"subtensr" + netuid` (they start with `5EYCAe5jLQhn6ofDS…`). Verified with `api.call.subnetInfoRuntimeApi.getSubnetAccountId(n)`: netuid 135 is `5EYCAe5jLQhn6ofDSwTtFK4UAQ6CBUcoHrtMYXQj9SSmEgDM` and netuid 0 is `…vqF6iY53erXNkwhyE1aCEgvi1NNs91F`.
  - Lending custody is also a `modl` account (`5EYCAe5fvnc…`).
  - **To get user TAO transfers, drop any `balances.Transfer` where either side starts with the bytes `modl`.**
  - After this filter, the 100-block run left only `balances.transfer*` calls (63 records).
- **Swap fee recipient.** The swap fee is sent from the pool to a recipient that is the same for every trade within a block but changes from block to block (for example `5HE6AZ…`, `5H95ku…`, `5C5JvX…`). It is **not** the Aura slot authority (checked). Who it is: UNVERIFIED, probably the block producer's payout account. It is plumbing; ignore it.
- **Fees paid in alpha.** In the same extrinsic, a `StakeRemoved(fee=0)` whose alpha equals `TransactionFeePaidWithAlpha.alpha_fee` appears. It is placed first, before the call's own events. It is a small real sell (about 0.0004–0.0007 TAO).

### 4.4 Phases
- **Initialization phase.** Seen here:
  - `balances.Deposit`/`Withdraw`, about 320 per block
  - `AutoStakeAdded`, `IncentiveAlphaEmittedToMiners`, `PoolLiquidityTaxed`, `StakerYieldSample`
  - `GammaEmissionMinted`, `BasketDeposited`, `StakeLocked`, `SetChildren`
  - `TimelockedWeightsRevealed`, `WeightsSet`, `CommitmentRevealed`
  - `lending.InterestCharged`, `LongInterestCharged`
  - `balances.Transfer` out of pools
  - `balances.Issued`
- **Finalization phase.** No events at all.
- **Trades.** No `StakeAdded` or `StakeRemoved` ever occurs outside `ApplyExtrinsic`.
- **Limit orders.** They execute inside a relayer's extrinsic, so they are in the ApplyExtrinsic phase.
- **Stored MEV-shield path.** It would dispatch in `on_initialize`, giving Initialization-phase events followed by `mevShield.ExtrinsicDispatched(index)`. **UNVERIFIED**: the queue is empty and the path is not in use. The parser still handles Initialization groups generically.

### 4.5 MEV shield (`b_shield.mjs`, `b_shield2.mjs`)
- **Pairing.** Block 9767839 shows the pattern: ext 10 is `submitEncrypted` (signer `5FnLiU…`, nonce 329) and ext 11 is `removeStakeLimit` (same signer, nonce 330).
  - Over 300 blocks, 129 carriers were followed immediately by the same signer at nonce+1, and 1 was followed in the next block.
  - The inner calls were `removeStakeLimit` 31, `proxy>addStake` 13, `batchAll>addStakeLimit…` 13, `addStakeLimit` 10, `burnedRegister` 10, `removeStakeFullLimit` 7, `evm.call` 4, `mintGamma` 3, `lending.openShort` 1, and others.
- **Orphan carriers.** The other 440 carriers had no inner transaction. 99 distinct signers submitted carriers; the top 7 submitted 51–70 each.
- **Carrier id.** `EncryptedSubmitted.id` is opaque. It is not blake2 of the ciphertext, not blake2 of the call, and not any extrinsic hash.
- **What the parser does.** `parseBlock` sets `shielded = true` when the previous extrinsic is a carrier from the same signer at nonce − 1.

### 4.6 Failed extrinsics
- **Rolled back.** In `system.ExtrinsicFailed` extrinsics, the call's own events are rolled back.
- **What remains.** The alpha-fee `StakeRemoved` and `TransactionFeePaidWithAlpha` remain. Example: block 9766053, ext 16, `removeStakeLimit` failed with `Module{index 7, error 0x09000000}`, yet `StakeRemoved[…,663867,150967807,50,0]` is still present.
- **Common failure errors** (pallet 7 is SubtensorModule; decode them with `api.registry.findMetaError`):
  - `removeStakeLimit` 0x4b and 0x09
  - `addStakeLimit` 0x54 and 0x0c
  - `registerLimit` 0x88
  - pallet 28 error 0x03
- **Non-atomic batches.** `utility.batch` can stop partway and emit `BatchInterrupted(index, error)`; `forceBatch` emits `ItemFailed(error)` for failed items.

### 4.7 Extrinsic hash
`ext.hash.toHex()` equals `blake2AsHex(ext.toU8a(), 256)` for 15 of 15 extrinsics checked in block 9768234 (`b_hash.mjs`).

---

## 5. Volume statistics (300 blocks, about 1 hour; `b_stats.mjs`, `b_thresh.mjs`)

**Per-block volume**

- Stake-related events per block average **2.27**, max **84**.
  - This counts `StakeAdded`/`Removed`/`Moved`/`Transferred`/`Swapped`/`StakeAndHotkeyTransferred`/`AddStakeBurn`/`AlphaBurned`/`AlphaRecycled`.
- `StakeAdded` plus `StakeRemoved` average 1.70 per block, max 56.
- After `parseBlock` normalization, the 100-block run gave about 0.75 non-transfer records per block plus 0.63 `tao_transfer`.

**Size distributions** (in TAO)

- **`StakeAdded`, all 219:** p50 0.088, p75 5, p90 15, p95 20, p99 30, max 514.2. The max is a root-netuid leg.
- **`StakeRemoved`, all 292:** p50 0.050, p90 9.85, p99 46.0, max 514.2.
- **Real non-root pool trades** (`StakeAdded`/`StakeRemoved` with `fee > 0`, netuid ≠ 0), 271 per hour:
  - Percentiles: **p50 0.29, p75 5.98, p90 15, p95 20, p99 40.3, max 50**. Sum 1,221 TAO per hour.
  - Counts at or above a size: ≥1 TAO 108/h (40%), ≥5 TAO 78/h, ≥10 TAO **52/h (19%)**, ≥20 TAO 18/h, ≥25 TAO **6/h (2.2%)**, ≥50 TAO **1/h**.
- **Composites**, by TAO amount:
  - StakeMoved (54): p50 0.0098, p95 20, max 514
  - StakeTransferred (39): p50 0.031, max 27.2
  - StakeSwapped (26): p50 2.13, p90 24.8, max 50
  - StakeAndHotkeyTransferred (6): max 0.17
- **User TAO transfers** (`balances.transfer*` calls, 185): p50 0.3, p90 42.5, p95 211, p99 1,276, max 1,958. Sum 7,438 TAO.

**Activity spread**

- **64 distinct netuids** were active in `StakeAdded`/`StakeRemoved` in the hour.
- Most active by event count: 24, 61, 0, 5, 116, 9, 107, 64, 28, 31, 50, 74.
- Most active by TAO volume: 0 (1,330), 50 (212), 135 (101), 28 (93), 110 (60), 3 (58), 107 (56), 92 (54), 116 (53).

**Suggested defaults**

- `largeTradeTao`: 10 (alert tier 1), 25 (tier 2), 50 (whale).
- `largeTransferTao`: 100 or more.
- Better still, make thresholds relative to pool depth. For example, flag trades at or above 0.5% of `SubnetTAO(netuid)`. Pool TAO for netuid 1 is about 19,832 TAO.

---

## 6. Latency and throughput (`b_latency.mjs`, 75 s live; `b_sample.mjs`; `b_parse_run.mjs`)
- **New heads:** each arrives 0.49–0.65 s after the block's timestamp. The first sample was mid-slot.
- **Finalized heads:** always `best − 2`. The lag behind the new-head notification was 19.5, 24.9, 25.7, 24.8 and 25.5 s (average about 24 s).
  - `subscribeFinalizedHeads` emits only the newest finalized header. Always fill gaps from `last+1` up to `finalized`.
- **Fetch cost:**
  - For the newest block, body plus events took an average of **228 ms** (204–249).
  - For historical blocks at concurrency 4, hash, body and events took p50 340 ms and p90 583 ms; body plus events alone took p50 251 ms.
  - `parseBlock` (which includes `api.at`) averaged **236–238 ms per block** at concurrency 3, and the 100 latest blocks parsed in 8.0 s.
- **Archive:**
  - Events took 70–130 ms.
  - The first `getBlock` of an old runtime took 0.5–1.2 s while it fetched that runtime's metadata.
  - `parseBlock` ran at **15.1 blocks/s** at concurrency 4.
  - Scanning 2,000 blocks of events only took 120 s at concurrency 4, about 16.7 blocks/s. No rate limiting was seen at about 8,000 requests in 2 minutes.
- **Payload size:** the compact JSON dump of events plus extrinsic summaries is about 59 KB per block, so do not store raw events.

---

## 7. History availability (`b_history.mjs`, `b_scan.mjs`, `b_archdepth.mjs`)
| Offset from head | Entrypoint: `getBlock` | Entrypoint: `events.at` / `api.at` | Archive (all ok) |
|---|---|---|---|
| −100 | ok | ok, ok | ok (spec 600) |
| −250 | ok | ok | ok |
| −300 | ok | ok in this probe; in the sampler, 5 blocks at −264…−284 failed | ok |
| −400 | ok | ok in this probe | ok |
| −1,000 | ok | **FAIL** "4003 UnknownBlock: State already discarded" | ok |
| −5,000 | ok | ok (a backend that keeps more state) | ok |
| −50,000 | **FAIL** | **FAIL** | ok (spec 502, `getBlock` 541 ms) |
| −500,000 | **FAIL** | **FAIL** | ok (spec 477, 1,237 ms) |
| −2,000,000 | **FAIL** | **FAIL** | ok (spec 377) |
| block 1 / 1,000,000 / 4,000,000 | – | – | ok (spec 101 / 127 / 202; 2023-03-20, 2023-08-06, 2024-10-08) |

Notes:

- The entrypoint is load-balanced, so the same request can succeed on one call and fail on the next. Treat state older than **about 250 blocks** as unavailable there.
- The `getBlock` failures happen because polkadot.js decodes the body using the metadata at that block, which needs state.
- **Backfill and restart rule:** catch up the last 250 or fewer blocks from the entrypoint. Use the **archive** for anything older or for any failure.
- `api.query.system.events.at(hash)` and `(await api.at(hash)).query.system.events()` gave identical event names on spec 477 and 377 blocks. `api.at` is still the recommended path because it is explicitly historic.

---

## 8. Reference `parseBlock(api, blockNumber)`
This is the exact file that was run: `C:/Users/Administrator/AppData/Local/Temp/2/claude/s/480798674204/scratchpad/probe/b_parse.mjs` (214 lines; ESM; amounts are BigInt).

**Record fields**

| Field | Meaning |
|---|---|
| `block`, `timestamp` (ms) | Block number and block time. |
| `extrinsicIndex`, `extrinsicHash`, `eventIndex` | Position of the source extrinsic and event. |
| `kind` | Record type (list below). |
| `netuid`, `originNetuid`, `destNetuid` | Subnet(s) affected. |
| `coldkey`, `destColdkey`, `hotkey`, `destHotkey` | Accounts, taken from the event. |
| `tao`, `alpha`, `destAlpha` | Amounts. |
| `fee`, `feeUnit`, `destFee`, `destFeeUnit` | Fees and their units. |
| `price` | Effective TAO per alpha. |
| `poolTrade` | False for same-subnet bookkeeping and root. |
| `call` (leaf), `outerCall`, `signer` | Producing call and extrinsic signer. |
| `shielded`, `success` | MEV-shield flag and extrinsic outcome. |
| limit orders only | `via`, `orderType`, `orderId`. |

**Kinds**

- Trades and stake operations: `buy`, `sell`, `root_stake`, `root_unstake`, `fee_sell`, `move`, `transfer`, `swap`, `buy_burn`.
- Burns: `burn`, `recycle`.
- Other pool flows: `basket_swap`, `gamma_mint`, `short_open`, `short_close`, `long_open`, `long_close`, `limit_order`.
- Plain TAO movement: `tao_transfer`.

`opts.stats` also receives `{hash, timestamp, specVersion, extrinsics, events, ...invariant counters}`.

```js
// Reference block parser for Bittensor (finney, spec 600) stake / trade activity.
// parseBlock(api, blockNumber) -> normalized transaction records (amounts are BigInt in rao / alpha-rao, 9 decimals).
const WRAPPERS = new Set([
  'proxy.proxy', 'proxy.proxyAnnounced', 'utility.asDerivative', 'utility.asProtectedDerivative', 'utility.asSafeDerivative',
  'utility.withWeight', 'utility.dispatchAs', 'utility.dispatchAsFallible', 'multisig.asMulti', 'multisig.asMultiThreshold1',
  'multisig.asMultiSafe', 'multisig.asMultiThreshold1Safe', 'sudo.sudo', 'sudo.sudoAs', 'sudo.sudoUncheckedWeight',
]);
const BATCHES = new Set(['utility.batch', 'utility.batchAll', 'utility.forceBatch']);
const MODL = [0x6d, 0x6f, 0x64, 0x6c]; // b"modl": PalletId-derived accounts (subnet pools "modlsubtensr..", lending custody, ...)

const isCall = (x) => x && typeof x === 'object' && typeof x.section === 'string' && x.callIndex !== undefined && x.args !== undefined;
const callName = (c) => `${c.section}.${c.method}`;
function innerCalls(call) {
  const out = [];
  for (const a of call.args) {
    if (isCall(a)) out.push(a);
    else if (Array.isArray(a) && a.length && isCall(a[0])) out.push(...a);
  }
  return out;
}
function firstLeaf(call) { const inner = innerCalls(call); return inner.length ? firstLeaf(inner[0]) : call; }
function leafNames(call) { const inner = innerCalls(call); return inner.length ? inner.flatMap(leafNames) : [callName(call)]; }
function hasBatch(call) { return BATCHES.has(callName(call)) || innerCalls(call).some(hasBatch); }
// Find the single batch node under wrappers; returns array of item leaf-call names, or null.
function batchItems(call) {
  const name = callName(call);
  if (BATCHES.has(name)) {
    const items = innerCalls(call);
    if (items.some(hasBatch)) return null; // nested batches: give up on per-item mapping
    return items.map((it) => callName(firstLeaf(it)));
  }
  if (WRAPPERS.has(name)) { const inner = innerCalls(call); return inner.length === 1 ? batchItems(inner[0]) : null; }
  return null;
}
const isModl = (acc) => { const u = acc.toU8a(); return MODL.every((b, i) => u[i] === b); };
const s = (x) => x.toString();
const big = (x) => x.toBigInt();
const num = (x) => x.toNumber();
const priceOf = (taoNet, alpha) => (alpha > 0n ? Number(taoNet) / Number(alpha) : null); // TAO per alpha

export async function parseBlock(api, blockNumber, opts = {}) {
  const hash = await api.rpc.chain.getBlockHash(blockNumber);
  if (hash.isEmpty) throw new Error(`block ${blockNumber} not found`);
  const apiAt = await api.at(hash); // decode events with the metadata valid at that block (runtime upgrades are frequent)
  const [signedBlock, records] = await Promise.all([api.rpc.chain.getBlock(hash), apiAt.query.system.events()]);
  const extrinsics = signedBlock.block.extrinsics;

  let timestamp = null;
  const exts = extrinsics.map((ex, i) => {
    const call = ex.method;
    const name = callName(call);
    if (name === 'timestamp.set') timestamp = Number(call.args[0].toString());
    return {
      i, call, name, hash: ex.hash.toHex(),
      signer: ex.isSigned ? ex.signer.toString() : null,
      nonce: ex.isSigned ? ex.nonce.toNumber() : null,
      leaves: [...new Set(leafNames(call))],
      items: batchItems(call),
    };
  });
  // MEV-shield: decrypted inner tx is placed right after its carrier (same signer, nonce+1)
  exts.forEach((x, i) => {
    const prev = exts[i - 1];
    x.shielded = !!(prev && prev.name === 'mevShield.submitEncrypted' && prev.signer === x.signer && prev.nonce + 1 === x.nonce);
  });

  // group events by phase
  const groups = new Map(); // key: extrinsic index | 'init' | 'final'
  records.forEach(({ phase, event }, idx) => {
    const key = phase.isApplyExtrinsic ? phase.asApplyExtrinsic.toNumber() : phase.isInitialization ? 'init' : 'final';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ idx, event });
  });

  const out = [];
  const stats = { stakeAdded: 0, stakeRemoved: 0, legsInComposite: 0, legsStandalone: 0, legsFee: 0, legsBurn: 0 };
  for (const [key, evs] of groups) {
    const x = typeof key === 'number' ? exts[key] : null;
    const failed = evs.some(({ event }) => event.section === 'system' && event.method === 'ExtrinsicFailed');
    const base = {
      block: blockNumber, timestamp, extrinsicIndex: x ? x.i : null, extrinsicHash: x ? x.hash : null,
      signer: x ? x.signer : null, outerCall: x ? x.name : `<${key === 'init' ? 'Initialization' : 'Finalization'}>`,
      shielded: x ? x.shielded : false, success: !failed,
    };
    // event -> leaf call (per batch item, counting utility.ItemCompleted/ItemFailed boundaries)
    let item = 0;
    const leafAt = new Map();
    for (const { idx, event } of evs) {
      leafAt.set(idx, x ? (x.items ? (x.items[item] ?? x.name) : x.leaves.length === 1 ? x.leaves[0] : x.leaves.join('+')) : base.outerCall);
      if (event.section === 'utility' && (event.method === 'ItemCompleted' || event.method === 'ItemFailed')) item++;
    }
    const legs = []; const burns = [];
    const rec = (idx, r) => out.push({ ...base, eventIndex: idx, call: leafAt.get(idx), ...r });
    const findLast = (arr, f) => { for (let i = arr.length - 1; i >= 0; i--) if (f(arr[i])) return arr[i]; return null; };
    const composite = (idx, kind, c) => {
      const rem = findLast(legs, (l) => l.type === 'rem' && !l.used && l.coldkey === c.coldkey && l.hotkey === c.hotkey && l.netuid === c.originNetuid);
      const add = findLast(legs, (l) => l.type === 'add' && !l.used && l.coldkey === c.destColdkey && l.hotkey === c.destHotkey && l.netuid === c.destNetuid);
      if (rem) { rem.used = true; stats.legsInComposite++; }
      if (add) { add.used = true; stats.legsInComposite++; }
      rec(idx, {
        kind, netuid: c.originNetuid, originNetuid: c.originNetuid, destNetuid: c.destNetuid,
        coldkey: c.coldkey, destColdkey: c.destColdkey, hotkey: c.hotkey, destHotkey: c.destHotkey,
        tao: c.tao, alpha: rem ? rem.alpha : null, destAlpha: add ? add.alpha : null,
        fee: rem ? rem.fee : null, feeUnit: 'alpha', destFee: add ? add.fee : null, destFeeUnit: 'tao',
        poolTrade: c.originNetuid !== c.destNetuid, // same-subnet move/transfer = bookkeeping only, no pool swap
      });
    };
    for (const { idx, event } of evs) {
      const k = `${event.section}.${event.method}`; const d = event.data;
      switch (k) {
        case 'subtensorModule.StakeAdded': // (coldkey, hotkey, tao_gross_incl_fee, alpha_received, netuid, fee_tao)
        case 'subtensorModule.StakeRemoved': // (coldkey, hotkey, tao_received, alpha_sold_net_of_fee, netuid, fee_alpha)
          if (k.endsWith('Added')) stats.stakeAdded++; else stats.stakeRemoved++;
          legs.push({ type: k.endsWith('Added') ? 'add' : 'rem', idx, coldkey: s(d[0]), hotkey: s(d[1]), tao: big(d[2]), alpha: big(d[3]), netuid: num(d[4]), fee: big(d[5]), used: false });
          break;
        case 'subtensorModule.StakeMoved': // (coldkey, origin_hotkey, origin_netuid, dest_hotkey, dest_netuid, tao)
          composite(idx, 'move', { coldkey: s(d[0]), destColdkey: s(d[0]), hotkey: s(d[1]), originNetuid: num(d[2]), destHotkey: s(d[3]), destNetuid: num(d[4]), tao: big(d[5]) });
          break;
        case 'subtensorModule.StakeTransferred': // (origin_coldkey, dest_coldkey, hotkey, origin_netuid, dest_netuid, tao)
          composite(idx, 'transfer', { coldkey: s(d[0]), destColdkey: s(d[1]), hotkey: s(d[2]), destHotkey: s(d[2]), originNetuid: num(d[3]), destNetuid: num(d[4]), tao: big(d[5]) });
          break;
        case 'subtensorModule.StakeSwapped': // (coldkey, hotkey, origin_netuid, dest_netuid, tao)
          composite(idx, 'swap', { coldkey: s(d[0]), destColdkey: s(d[0]), hotkey: s(d[1]), destHotkey: s(d[1]), originNetuid: num(d[2]), destNetuid: num(d[3]), tao: big(d[4]) });
          break;
        case 'subtensorModule.StakeAndHotkeyTransferred': // named fields
          composite(idx, 'transfer', { coldkey: s(d[0]), destColdkey: s(d[1]), hotkey: s(d[2]), destHotkey: s(d[3]), originNetuid: num(d[4]), destNetuid: num(d[5]), tao: big(d[6]) });
          break;
        case 'subtensorModule.AlphaBurned': // (coldkey, hotkey, alpha, netuid)
        case 'subtensorModule.AlphaRecycled':
          burns.push({ kind: k.endsWith('Burned') ? 'burn' : 'recycle', idx, coldkey: s(d[0]), hotkey: s(d[1]), alpha: big(d[2]), netuid: num(d[3]), used: false });
          break;
        case 'subtensorModule.AddStakeBurn': { // (netuid, hotkey, amount_tao, alpha) after StakeAdded + AlphaBurned
          const net = num(d[0]); const hk = s(d[1]); const a = big(d[3]);
          // NB: AlphaBurned.alpha can be 1 rao below the bought alpha (share-pool rounding) -> do not match on exact alpha
          const leg = findLast(legs, (l) => l.type === 'add' && !l.used && l.hotkey === hk && l.netuid === net);
          const b = findLast(burns, (y) => !y.used && y.kind === 'burn' && y.netuid === net && y.hotkey === hk);
          if (leg) { leg.used = true; stats.legsBurn++; }
          if (b) b.used = true;
          rec(idx, { kind: 'buy_burn', netuid: net, coldkey: leg ? leg.coldkey : null, hotkey: hk, tao: big(d[2]), alpha: a, burnedAlpha: b ? b.alpha : null, fee: leg ? leg.fee : null, feeUnit: 'tao', price: leg ? priceOf(leg.tao - leg.fee, a) : null, poolTrade: true });
          break;
        }
        case 'subtensorModule.TransactionFeePaidWithAlpha': { // (who, netuid, alpha_fee, tao_amount): tx fee paid by selling alpha
          const who = s(d[0]); const net = num(d[1]); const af = big(d[2]);
          // the fee sale runs in the tx extension (pre-dispatch) => it is the FIRST StakeRemoved of the extrinsic, fee field 0
          const leg = legs.find((l) => l.type === 'rem' && !l.used && l.coldkey === who && l.netuid === net && l.alpha === af)
            || legs.find((l) => l.type === 'rem' && !l.used && l.coldkey === who && l.netuid === net && l.fee === 0n);
          if (leg) { leg.used = true; leg.fee_sale = true; stats.legsFee++; rec(leg.idx, { kind: 'fee_sell', netuid: net, coldkey: who, hotkey: leg.hotkey, tao: leg.tao, alpha: af, fee: 0n, feeUnit: 'alpha', txFeeTao: big(d[3]), poolTrade: true }); }
          break;
        }
        case 'limitOrders.OrderExecuted': { // (order_id, signer, netuid, order_type, amount_in, amount_out)
          const who = s(d[1]); const net = num(d[2]); const ot = s(d[3]);
          const want = ot === 'LimitBuy' ? 'add' : 'rem';
          const leg = findLast(legs, (l) => l.type === want && !l.used && l.coldkey === who && l.netuid === net);
          if (leg) { leg.via = 'limitOrder'; leg.orderType = ot; leg.orderId = d[0].toHex(); leg.orderAmountIn = big(d[4]); leg.orderAmountOut = big(d[5]); }
          else rec(idx, { kind: 'limit_order', netuid: net, coldkey: who, orderType: ot, orderId: d[0].toHex(), amountIn: big(d[4]), amountOut: big(d[5]) }); // e.g. batched/netted execution (UNVERIFIED)
          break;
        }
        case 'subtensorModule.BasketSwapped': // (hotkey, origin_netuid, dest_netuid, alpha_sold, tao_mid, alpha_bought): validator basket rebalance, no StakeAdded/Removed
          rec(idx, { kind: 'basket_swap', netuid: num(d[1]), originNetuid: num(d[1]), destNetuid: num(d[2]), hotkey: s(d[0]), alpha: big(d[3]), tao: big(d[4]), destAlpha: big(d[5]), poolTrade: true });
          break;
        case 'subtensorModule.GammaMinted': // (netuid, coldkey, hotkey, cap, tao, alpha, value, gamma): TAO buys alpha that is burned for gamma
          rec(idx, { kind: 'gamma_mint', netuid: num(d[0]), coldkey: s(d[1]), hotkey: s(d[2]), tao: big(d[4]), alpha: big(d[5]), poolTrade: true });
          break;
        case 'lending.PositionOpened': // (who, netuid, q, proceeds, collateral): q alpha minted & sold for proceeds TAO
          rec(idx, { kind: 'short_open', netuid: num(d[1]), coldkey: s(d[0]), alpha: big(d[2]), tao: big(d[3]), collateral: big(d[4]), poolTrade: true });
          break;
        case 'lending.PositionClosed': // (who, netuid, alpha, cost, refund): alpha bought back for cost TAO and burned
          rec(idx, { kind: 'short_close', netuid: num(d[1]), coldkey: s(d[0]), alpha: big(d[2]), tao: big(d[3]), refund: big(d[4]), poolTrade: true });
          break;
        case 'lending.BuyLongOpened': // (who, netuid, lifted_tao, lifted_alpha, collateral_locked, alpha_bought)
          rec(idx, { kind: 'long_open', netuid: num(d[1]), coldkey: s(d[0]), tao: big(d[2]), alpha: big(d[5]), poolTrade: true });
          break;
        case 'lending.BuyLongClosed': // (who, netuid, lifted_tao, alpha_sold, collateral_returned, interest_burned)
          rec(idx, { kind: 'long_close', netuid: num(d[1]), coldkey: s(d[0]), tao: big(d[2]), alpha: big(d[3]), poolTrade: true });
          break;
        case 'balances.Transfer': { // plain TAO transfer between non-pallet accounts
          if (isModl(d[0]) || isModl(d[1])) break; // pool / fee / custody plumbing
          rec(idx, { kind: 'tao_transfer', netuid: null, coldkey: s(d[0]), destColdkey: s(d[1]), tao: big(d[2]) });
          break;
        }
        default: break;
      }
    }
    // failed extrinsic: call events were rolled back; surviving StakeRemoved = alpha sold to pay the tx fee
    for (const l of legs) {
      if (l.used) continue;
      if (failed && l.type === 'rem') { stats.legsFee++; rec(l.idx, { kind: 'fee_sell', netuid: l.netuid, coldkey: l.coldkey, hotkey: l.hotkey, tao: l.tao, alpha: l.alpha, fee: l.fee, feeUnit: 'alpha', poolTrade: true }); continue; }
      stats.legsStandalone++;
      const root = l.netuid === 0; // root: 1 TAO = 1 alpha, no pool, fee 0
      const kind = l.type === 'add' ? (root ? 'root_stake' : 'buy') : (root ? 'root_unstake' : 'sell');
      const r = {
        kind, netuid: l.netuid, coldkey: l.coldkey, hotkey: l.hotkey, tao: l.tao, alpha: l.alpha, fee: l.fee,
        feeUnit: l.type === 'add' ? 'tao' : 'alpha', poolTrade: !root,
        price: root ? 1 : l.type === 'add' ? priceOf(l.tao - l.fee, l.alpha) : priceOf(l.tao, l.alpha), // effective TAO/alpha incl. slippage, excl. fee
      };
      if (l.via) Object.assign(r, { via: l.via, orderType: l.orderType, orderId: l.orderId, orderAmountIn: l.orderAmountIn, orderAmountOut: l.orderAmountOut });
      rec(l.idx, r);
    }
    for (const b of burns) if (!b.used) rec(b.idx, { kind: b.kind, netuid: b.netuid, coldkey: b.coldkey, hotkey: b.hotkey, alpha: b.alpha, poolTrade: false });
  }
  out.sort((a, b) => a.eventIndex - b.eventIndex);
  if (opts.stats) Object.assign(opts.stats, stats, { hash: hash.toHex(), timestamp, specVersion: apiAt.runtimeVersion.specVersion.toNumber(), extrinsics: exts.length, events: records.length });
  return out;
}
```

### 8.1 Run results (`b_parse_run.mjs 100`, latest finalized blocks 9,768,108–9,768,207)
```
parsed 100 blocks 9768108..9768207 in 8023 ms (avg 238 ms/block, 3 concurrent); archive fallbacks: 0
invariant (every StakeAdded/StakeRemoved consumed exactly once): { stakeAdded: 34, stakeRemoved: 45, legsInComposite: 12, legsStandalone: 57, legsFee: 0, legsBurn: 10 } ok = true
records by kind: { tao_transfer: 63, buy: 17, sell: 38, swap: 6, buy_burn: 10, short_open: 1, root_stake: 1, burn: 4, gamma_mint: 1, root_unstake: 1 }
kind <- leaf call: sell<-removeStakeLimit 27, buy<-addStakeLimit 13, buy_burn<-addStakeBurn 10, sell<-removeStakeFullLimit 8, buy<-addStake 4,
  swap<-swapStakeLimit 3, swap<-evm.call 2, sell<-removeStake 2, swap<-swapStake 1, short_open<-lending.openShort 1, gamma_mint<-mintGamma 1, sell<-unstakeAll 1 ...
```
The "burn ← addStakeBurn" count of 3 in that run came from the earlier exact-alpha match, which was then fixed (section 9). The rerun over 40 blocks (`b_parse_run.mjs 40`, 9,768,188–9,768,227) passed the invariant and recorded `sell 14, buy 4, buy_burn 3, transfer 3, swap 2, gamma_mint 2, move 1, burn 1 (burnAlpha), root_unstake 1, tao_transfer 19`.

Targeted older blocks parsed on the archive (`b_parse_some.mjs 9767840 9767844 9766435 9766053 9766560`) passed the invariant in every block:

- the `fee_sell` and same-subnet `move` cases (block 9767840);
- nested `proxy > forceBatch > proxy` with per-item leaf calls (9767844);
- the limit-order sell annotation and the EVM swap (9766435);
- the failed extrinsic giving `fee_sell` with `success:false` (9766053);
- `basket_swap` (9766560).

Sample output records (BigInt values serialized as strings; some records omit `timestamp`/`extrinsicHash`/`shielded` for brevity):
```json
{"block":9768108,"timestamp":1797821748000,"extrinsicIndex":9,"extrinsicHash":"0x9297208ab6a7e2e0bea4bafba5ac129729b4ea901f70d8302c40ae255859e925","signer":"5HYE7z3xTcrN1rqz54NyZRAkehFfRMcaEcdoMq5g5ATET5wQ","outerCall":"utility.batchAll","shielded":false,"success":true,"eventIndex":353,"call":"subtensorModule.addStakeLimit","kind":"buy","netuid":80,"coldkey":"5HYE7z3xTcrN1rqz54NyZRAkehFfRMcaEcdoMq5g5ATET5wQ","hotkey":"5HK5tp6t2S59DywmHRWPBVJeJ86T61KjurYqeooqj8sREpeN","tao":"4086628206","alpha":"387808189379","fee":"2057812","feeUnit":"tao","poolTrade":true,"price":0.010532450076778038}
{"block":9768111,"timestamp":1797821784000,"extrinsicIndex":9,"extrinsicHash":"0x2ff7257246090c5c94f1877e2130f4d306497c9937247415370200fa1eecee86","signer":"5DLzTdbcLkZ8FRuTXB5DeBgUuVEjJbZZwkfNF5R1S6QtL8b6","outerCall":"subtensorModule.removeStakeFullLimit","shielded":true,"success":true,"eventIndex":351,"call":"subtensorModule.removeStakeFullLimit","kind":"sell","netuid":120,"coldkey":"5DLzTdbcLkZ8FRuTXB5DeBgUuVEjJbZZwkfNF5R1S6QtL8b6","hotkey":"5GKH9FPPnWSUoeeTJp19wVtd84XqFW4pyK2ijV2GsFbhTrP1","tao":"99899373","alpha":"2386886571","fee":"1202516","feeUnit":"alpha","poolTrade":true,"price":0.04185342287050808}
{"block":9768112,"extrinsicIndex":13,"signer":"5Eq8Kfvb2eNMHA51GECihhudtVaQnDQ4g73cHidK47xMT4Ky","outerCall":"proxy.proxy","shielded":true,"success":true,"eventIndex":375,"call":"subtensorModule.swapStake","kind":"swap","netuid":0,"originNetuid":0,"destNetuid":50,"coldkey":"5HDsLdo4HUhaRGD51J9XxRTbSosnMuZLrPkhDtuKBNanJCmY","destColdkey":"5HDsLdo4HUhaRGD51J9XxRTbSosnMuZLrPkhDtuKBNanJCmY","hotkey":"5E2LP6EnZ54m3wS8s1yPvD5c3xo71kQroBw7aUVK32TKeZ5u","destHotkey":"5E2LP6EnZ54m3wS8s1yPvD5c3xo71kQroBw7aUVK32TKeZ5u","tao":"50000000000","alpha":"50000000000","destAlpha":"11268678096438","fee":"0","feeUnit":"alpha","destFee":"25177386","destFeeUnit":"tao","poolTrade":true}
{"block":9768208,"extrinsicIndex":12,"signer":"5HaoapEjjW5j4TsUJmXToWS2Xx75cPqXKU3DAF5nRrdNCTNP","outerCall":"subtensorModule.transferStake","success":true,"eventIndex":358,"call":"subtensorModule.transferStake","kind":"transfer","netuid":68,"originNetuid":68,"destNetuid":68,"coldkey":"5HaoapEjjW5j4TsUJmXToWS2Xx75cPqXKU3DAF5nRrdNCTNP","destColdkey":"5H1cC338GdxW8SP9sWFb6Rbqwp9c6u53kw339DQWA3xbwuZL","hotkey":"5HmBXdq8NjV6Ns97n9yVSWwiPgYoKVKfiu7jBzWYpCewZ2fY","destHotkey":"5HmBXdq8NjV6Ns97n9yVSWwiPgYoKVKfiu7jBzWYpCewZ2fY","tao":"661261792","alpha":"50220000000","destAlpha":"50220000000","fee":"0","feeUnit":"alpha","destFee":"0","destFeeUnit":"tao","poolTrade":false}
{"block":9768210,"extrinsicIndex":18,"outerCall":"subtensorModule.moveStake","eventIndex":406,"call":"subtensorModule.moveStake","kind":"move","netuid":8,"originNetuid":8,"destNetuid":8,"coldkey":"5EjfvkK5NzwDegKAub73rXDrgwUxnEuo26Dsi4mGJ6FV7jc5","hotkey":"5Epvy4L2Nk5dfBK3fHXHmSxiijK6Pk7PEsc9kJjecdH1fZmz","destHotkey":"5FeNwZ5oAqcJMitNqGx71vxGRWJhsdTqxFGVwPRfg8h2UZmo","tao":"226214722","alpha":"6029999999","destAlpha":"6029999999","fee":"0","poolTrade":false}
{"block":9766435,"extrinsicIndex":13,"signer":"5C54d4CAWRbYdUjWDLq3DgwYXYWvrAWnS4VBo4U8YC1XyXD3","outerCall":"limitOrders.executeOrders","shielded":false,"success":true,"eventIndex":398,"call":"limitOrders.executeOrders","kind":"sell","netuid":53,"coldkey":"5CQBKc8nXsmgDyR4L8daUY1Xq2evTNhLaNNJoAsp68hWjMQ4","hotkey":"5E4z3h9yVhmQyCFWNbY9BPpwhx4xFiPwq3eeqmBgVF6KULde","tao":"5088885199","alpha":"184404579078","fee":"92903287","feeUnit":"alpha","poolTrade":true,"price":0.027596306037755647,"via":"limitOrder","orderType":"TakeProfit","orderId":"0xa60d99174ded865e98c43a0cd73a0a90f862ff2964682f18a27bf09e6daf3583","orderAmountIn":"184497482365","orderAmountOut":"5081251872"}
{"block":9767840,"extrinsicIndex":22,"signer":"5Gbts8nWj89fTbiAutKX9e7fQcWdXDVGJ6eyqkQzLHR3Lm8Q","outerCall":"subtensorModule.moveStake","eventIndex":412,"call":"subtensorModule.moveStake","kind":"fee_sell","netuid":2,"coldkey":"5Gbts8nWj89fTbiAutKX9e7fQcWdXDVGJ6eyqkQzLHR3Lm8Q","hotkey":"5CwL7enV3rXBRQai6nsPREhP79n72jhSFwEz7oSFiSEUsjqb","tao":"388380","alpha":"134190313","fee":"0","feeUnit":"alpha","txFeeTao":"388380","poolTrade":true}
{"block":9768113,"extrinsicIndex":13,"outerCall":"utility.batchAll","eventIndex":388,"call":"subtensorModule.addStakeBurn","kind":"buy_burn","netuid":116,"coldkey":"5CNWfyQtWs2azR2xbDtRnq7sqX2PQArSBQ1TP81FeTV5ByE7","hotkey":"5CNWfyQtWs2azR2xbDtRnq7sqX2PQArSBQ1TP81FeTV5ByE7","tao":"12500000","alpha":"945087792","fee":"6294","feeUnit":"tao","price":0.013219624785926766,"poolTrade":true}
{"block":9768142,"extrinsicIndex":12,"signer":"5HTWtLU6g2naxoUBEwieuCyFFbUQ82p93pGFMgPqh3YoG4hc","outerCall":"proxy.proxy","shielded":true,"eventIndex":367,"call":"lending.openShort","kind":"short_open","netuid":35,"coldkey":"5D4znX8AyyqMeiEyQWMmw1fX73RYLx6WR3aUMH6qR1TqCs31","alpha":"231639425252","tao":"4981824860","collateral":"20016670658","poolTrade":true}
{"block":9768108,"extrinsicIndex":9,"outerCall":"utility.batchAll","eventIndex":349,"call":"balances.transferKeepAlive","kind":"tao_transfer","netuid":null,"coldkey":"5HYE7z3xTcrN1rqz54NyZRAkehFfRMcaEcdoMq5g5ATET5wQ","destColdkey":"5GNvr71j6uCCXhFJMehSCUXpffhsSzYwHwL6x8N2Z8fvVG8d","tao":"12413323"}
```

---

## 9. Live indexer loop (run for 45 s with `b_live.mjs`; it follows finalized heads, fills gaps and falls back to the archive)
```js
import { ApiPromise, WsProvider } from '@polkadot/api';
import { parseBlock } from './b_parse.mjs';
const mk = (url) => ApiPromise.create({ provider: new WsProvider(url, 2500, {}, 60000), noInitWarn: true });
const api = await mk('wss://entrypoint-finney.opentensor.ai:443');
const archive = await mk('wss://archive.chain.opentensor.ai:443');
const BIG = 10n * 10n ** 9n; // 10 TAO "large" threshold
let last = (await api.rpc.chain.getHeader(await api.rpc.chain.getFinalizedHead())).number.toNumber() - 5; // load from DB in production
let busy = false;
async function catchUp(target) {
  if (busy) return; busy = true;
  try {
    while (last < target) {
      const n = last + 1;
      let recs;
      try { recs = await parseBlock(api, n); } catch (e) { recs = await parseBlock(archive, n); } // state pruned on this backend
      const big = recs.filter((r) => r.tao != null && r.tao >= BIG);
      // ... upsert recs (key: block+eventIndex), raise alerts for `big`, watched coldkeys, owner coldkeys ...
      last = n; // persist
    }
  } finally { busy = false; }
}
await catchUp((await api.rpc.chain.getHeader(await api.rpc.chain.getFinalizedHead())).number.toNumber());
const unsub = await api.rpc.chain.subscribeFinalizedHeads((h) => { catchUp(h.number.toNumber()).catch(console.error); });
```
Output of the run:
```
#9768218 records=1 trades=0 large(>=10 TAO)=tao_transfer:null:31.13
#9768221 records=2 trades=1 large(>=10 TAO)=sell:51:14.66
#9768226 records=1 trades=1 large(>=10 TAO)=-     (blocks 9768218..9768226 processed, one per finalized head)
```
The fix for the parser's exact-alpha match was a code change. `AlphaBurned` can be 1 rao below the bought alpha; block 9768169 showed 944,999,546 burned against 944,999,547 bought. `AddStakeBurn` now matches by netuid and hotkey only. This fix is included in the code above.

---

## 10. Recommendations for the viewer
- **Primary key** for a record: `(block, eventIndex)`. The extrinsic is identified by `(block, extrinsicIndex)` or `extrinsicHash`. The hash alone is not unique across blocks in Substrate.
- **Per-subnet trade feed:** use kinds `buy`, `sell`, `buy_burn`, `gamma_mint`, `short_open`, `short_close`, `long_*`, `basket_swap`, plus `swap`, `move` and `transfer` where `poolTrade` is true (show these on both the origin and destination subnet). Hide `fee_sell` and same-subnet `move`/`transfer`, or show them greyed out.
- **Coldkey tracking:** match `coldkey` or `destColdkey`, never the signer.
- **Owner-coldkey tracking:** resolve the owner from storage (`subtensorModule.subnetOwner`, which is another agent's scope) and match `coldkey`. Watch `SubnetOwnerChanged`, `SubnetOwnerHotkeySet` and `ColdkeySwapped` to keep the mapping current.
- **Extra signals worth surfacing:**
  - limit orders (`via:'limitOrder'`, `orderType` TakeProfit or StopLoss);
  - shielded (MEV-protected) trades;
  - short opens and closes (`lending`);
  - buy-and-burn;
  - `TaoUsdPriceFed`, which gives a free on-chain TAO/USD price every 25 blocks, so USD values need no external API.
- **Restarts:** persist `last`. On restart, read from the entrypoint when `fin − last` is 250 or less, otherwise from the archive (about 15 blocks/s).
