// Narrow decoder for the deployed RAILGUN v2 Shield and Unshield events.
// Defaults are Ethereum mainnet WETH; pass { proxy, token } for another pool.
export const RAILGUN_PROXY = "0xfa7093cdd9ee6932b4eb2c9e1cde7ce00b1fa4b9";
export const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
export const SHIELD_TOPIC =
  "0x3a5b9dc26075a3801a6ddccf95fec485bb7500a91b44cec1add984c21ee6db3b";
export const NULLIFIED_TOPIC =
  "0x781745c57906dc2f175fec80a9c691744c91c48a34a83672c41c2604774eb11f";
// RailgunLogic.sol: Unshield(address,(uint8,address,uint256),uint256,uint256).
export const UNSHIELD_TOPIC =
  "0xd93cf895c7d5b2cd7dc7a098b678b3089f37d91f48d9b83a0800a91cbdf05284";
export const CONFIRMATIONS = 64;
const hex = (n) => `0x${n.toString(16)}`;

export function decodeShield(data) {
  if (!/^0x(?:[a-f0-9]{64})+$/i.test(data))
    throw Error("Malformed Shield event data.");
  const words = data.slice(2).match(/.{64}/g);
  const word = (i) => {
    if (i >= words.length) throw Error("Truncated Shield event.");
    return BigInt(`0x${words[i]}`);
  };
  if (words.length < 5) throw Error("Truncated Shield event.");
  const pointer = word(2);
  if (pointer < 160n || pointer % 32n || pointer > BigInt(data.length / 2))
    throw Error("Invalid commitment array offset.");
  const offset = Number(pointer / 32n),
    count = Number(word(offset));
  if (
    !Number.isSafeInteger(count) ||
    count > 100000 ||
    offset + 1 + count * 5 > words.length
  )
    throw Error("Invalid commitment array length.");
  const commitments = [];
  for (let i = 0; i < count; i++) {
    const start = offset + 1 + i * 5;
    const type = word(start + 1),
      address = word(start + 2),
      value = word(start + 4);
    if (type > 2n || address >= 2n ** 160n || value >= 2n ** 120n)
      throw Error("Invalid commitment fields.");
    commitments.push({
      tokenType: Number(type),
      tokenAddress: `0x${address.toString(16).padStart(40, "0")}`,
      value,
    });
  }
  return commitments;
}

export function foldShieldLogs(logs, { proxy = RAILGUN_PROXY, token = WETH } = {}) {
  // token: one address, null (every ERC-20) or an array of addresses. With null
  // or an array, each row has its token.
  const tagged = token === null || Array.isArray(token),
    keep = Array.isArray(token) ? (t) => token.includes(t) : (t) => token === null || t === token;
  const transactions = new Map(),
    seen = new Set();
  for (const log of logs) {
    if (log.removed)
      throw Error("RPC returned a removed log. Retry the update.");
    if (log.address?.toLowerCase() !== proxy)
      throw Error(`RPC returned a log from another contract (${String(log.address).slice(0, 42)}, not ${proxy}).`);
    if (!/^0x[a-f0-9]{64}$/i.test(log.transactionHash || ""))
      throw Error("Missing transaction hash.");
    const block = Number(log.blockNumber),
      index = Number(log.logIndex);
    if (
      !Number.isSafeInteger(block) ||
      block < 0 ||
      !Number.isSafeInteger(index) ||
      index < 0
    )
      throw Error("Missing log position.");
    const id = `${log.transactionHash.toLowerCase()}:${index}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const key = log.transactionHash.toLowerCase();
    const row = transactions.get(key) || {
      block,
      index,
      notes: [],
      internal: false,
      hash: key,
    };
    if (row.block !== block) throw Error("Inconsistent transaction block.");
    row.index = Math.min(row.index, index);
    const topic = log.topics?.[0]?.toLowerCase();
    if (topic === NULLIFIED_TOPIC) row.internal = true;
    else if (topic === SHIELD_TOPIC) {
      for (const c of decodeShield(log.data))
        if (c.tokenType === 0 && keep(c.tokenAddress))
          row.notes.push([c.tokenAddress, c.value]);
    } else throw Error("Unexpected event topic.");
    transactions.set(key, row);
  }
  // Public shields: one row per transaction (sum). Reshields (Nullified): one row per note.
  // kind: "public" | "reshield" — settled here for pool v3 (R0.3) and buildPool (SDK-4).
  // token null or an array: public rows per transaction and token, each row with its token.
  const kept = [],
    tag = (r, t) => (tagged ? { ...r, token: t } : r);
  for (const row of [...transactions.values()].sort(
    (a, b) => a.block - b.block || a.index - b.index,
  )) {
    if (!row.notes.length) continue;
    if (row.internal) {
      for (const [t, amountWei] of row.notes)
        kept.push(tag({ block: row.block, amountWei, hash: row.hash, kind: "reshield" }, t));
    } else {
      // notes: how many notes of the token the transaction shielded (a count, OD-2).
      const sums = new Map();
      for (const [t, value] of row.notes) {
        const sum = sums.get(t) ?? { amountWei: 0n, notes: 0 };
        sum.amountWei += value;
        sum.notes += 1;
        sums.set(t, sum);
      }
      for (const [t, { amountWei, notes }] of sums)
        kept.push(tag({ block: row.block, amountWei, hash: row.hash, kind: "public", notes }, t));
    }
  }
  return {
    // Count of reshield note rows found (formerly "internal shields excluded").
    removedInternal: kept.filter((r) => r.kind === "reshield").length,
    kept,
  };
}

// A rate limit passes with time. A refusal (a range or batch over the limit of a
// plan, for example) gives the same answer each time. Anything else can be either.
const RATE_LIMIT = "rate limit",
  REFUSED = "refused";
const failure = (kind) => Object.assign(Error("RPC request failed."), { kind });
function kindOf(status, error) {
  if (status === 429 || error?.code === -32005 || error?.code === 429 || /rate.?limit|too many requests/i.test(error?.message ?? ""))
    return RATE_LIMIT;
  if (status === 400 || status === 401 || status === 403 || error?.code === -32602) return REFUSED;
}

/**
 * A JSON-RPC client. Each call goes to the endpoints in order until one answers.
 * When none does, it waits and asks again those that did not refuse the call:
 * `retries` times after other errors, `rateLimitRetries` times after a rate limit.
 */
export function makeRpc({
  urls,
  fetchImpl = fetch,
  timeoutMs = 30000,
  retries = 2,
  rateLimitRetries = 7,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const endpoints =
    urls ||
    [
      process.env.RPC_URL,
      "https://gateway.tenderly.co/public/mainnet",
      "https://rpc.mevblocker.io",
      "https://eth.drpc.org",
    ].filter(Boolean);
  let id = 0;
  const resultOf = (status, item) => {
    if (!item || item.error || !Object.hasOwn(item, "result")) throw failure(kindOf(status, item?.error));
    return item.result;
  };
  // Posts `payload` and returns read(status, body) of the first good answer, else undefined.
  const post = async (payload, read) => {
    let open = endpoints.map((url) => ({ url, failures: 0 }));
    for (let round = 0; open.length; round++) {
      // 0.3 s, 0.6 s, … up to 20 s, with jitter so that parallel calls spread out.
      if (round) await wait(Math.min(20000, 300 * 2 ** (round - 1)) * (0.75 + Math.random() / 2));
      const again = [];
      for (const endpoint of open) {
        try {
          const response = await fetchImpl(endpoint.url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(timeoutMs),
          });
          const body = await response.json().catch(() => null);
          if (response.ok === false) throw failure(kindOf(response.status, body?.error));
          return { value: read(response.status, body) };
        } catch ({ kind }) {
          if (kind === REFUSED) continue;
          endpoint.failures++;
          if (endpoint.failures <= (kind === RATE_LIMIT ? rateLimitRetries : retries)) again.push(endpoint);
        }
      }
      open = again;
    }
  };
  const call = async (method, params = []) => {
    const answer = await post({ jsonrpc: "2.0", id: ++id, method, params }, resultOf);
    if (answer) return answer.value;
    // Never include the RPC URL: it can contain an access key.
    throw Error(
      `Ethereum RPC failed for ${method}. Try RPC_URL with an archive-capable mainnet endpoint.`,
    );
  };
  /** Many calls in one JSON-RPC batch request: [[method, params]] → results, in order. */
  call.batch = async (calls) => {
    const answer = await post(
      calls.map(([method, params], i) => ({ jsonrpc: "2.0", id: i, method, params })),
      (status, body) => {
        if (!Array.isArray(body)) resultOf(status, body?.error ? body : null);
        if (body.length !== calls.length) throw failure();
        const results = [];
        for (const item of body) results[item.id] = resultOf(status, item);
        return results;
      },
    );
    if (answer) return answer.value;
    throw Error("Ethereum RPC batch failed.");
  };
  return call;
}

/**
 * First block with timestamp >= `timestamp`. It guesses from the time gap
 * (interpolation), and bisects on alternate steps, so it always ends.
 */
export async function blockAtTime(rpc, timestamp, head) {
  const timeOf = async (n) => {
    const block = await rpc("eth_getBlockByNumber", [hex(n), false]);
    const time = Number(block?.timestamp);
    if (!Number.isSafeInteger(time)) throw Error("Missing block timestamp.");
    return time;
  };
  let high = head,
    tHigh = await timeOf(head);
  if (tHigh < timestamp) return head + 1;
  // Find a low block before the timestamp: guess 12 s blocks, then step back further.
  let step = Math.ceil((tHigh - timestamp) / 12) + 100,
    low = Math.max(0, head - step),
    tLow = await timeOf(low);
  while (tLow >= timestamp && low > 0) {
    high = low;
    tHigh = tLow;
    step *= 2;
    low = Math.max(0, high - step);
    tLow = await timeOf(low);
  }
  if (tLow >= timestamp) return low;
  // Now tLow < timestamp <= tHigh.
  for (let bisect = false; high - low > 1; bisect = !bisect) {
    let middle = bisect
      ? Math.floor((low + high) / 2)
      : low + Math.floor(((timestamp - tLow) * (high - low)) / (tHigh - tLow || 1));
    middle = Math.min(high - 1, Math.max(low + 1, middle));
    const time = await timeOf(middle);
    if (time < timestamp) (low = middle), (tLow = time);
    else (high = middle), (tHigh = time);
  }
  return high;
}

export function foldUnshieldLogs(logs, { proxy = RAILGUN_PROXY, token = WETH } = {}) {
  const transactions = new Map(),
    seen = new Set();
  for (const log of logs) {
    const block = Number(log.blockNumber),
      index = Number(log.logIndex);
    if (
      log.removed ||
      log.address?.toLowerCase() !== proxy ||
      log.topics?.length !== 1 ||
      log.topics[0].toLowerCase() !== UNSHIELD_TOPIC ||
      !/^0x[a-f0-9]{64}$/i.test(log.transactionHash || "") ||
      !Number.isSafeInteger(block) ||
      block < 0 ||
      !Number.isSafeInteger(index) ||
      index < 0
    )
      throw Error("Invalid Unshield log.");
    if (!/^0x(?:[a-f0-9]{64}){6}$/i.test(log.data || ""))
      throw Error("Malformed Unshield event data.");
    const [recipient, type, address, subId, amount] = log.data
      .slice(2)
      .match(/.{64}/g)
      .map((w) => BigInt(`0x${w}`));
    if (recipient >= 2n ** 160n || type > 2n || address >= 2n ** 160n)
      throw Error("Invalid Unshield fields.");
    const key = log.transactionHash.toLowerCase(),
      id = `${key}:${index}`;
    if (seen.has(id)) continue;
    seen.add(id);
    // token null: every ERC-20, one row per transaction and token.
    if (type !== 0n || (token !== null && address !== BigInt(token)) || amount === 0n)
      continue;
    if (subId !== 0n) throw Error("Invalid ERC20 token sub-ID.");
    const tokenAddress = `0x${address.toString(16).padStart(40, "0")}`,
      rowKey = `${key}:${tokenAddress}`;
    const row = transactions.get(rowKey) || { block, index, amountWei: 0n, token: tokenAddress };
    if (row.block !== block) throw Error("Inconsistent transaction block.");
    row.amountWei += amount;
    row.index = Math.min(row.index, index);
    transactions.set(rowKey, row);
  }
  return {
    removedInternal: 0,
    kept: [...transactions.values()]
      .sort((a, b) => a.block - b.block || a.index - b.index)
      .map(({ block, amountWei, token: t }) =>
        token === null ? { block, amountWei, token: t } : { block, amountWei },
      ),
  };
}

export function readDeposits(rpc, fromBlock, toBlock, onProgress = () => {}, pool = {}) {
  return readEvents(
    rpc,
    fromBlock,
    toBlock,
    onProgress,
    [SHIELD_TOPIC, NULLIFIED_TOPIC],
    foldShieldLogs,
    pool,
  );
}

export async function readWithdrawals(
  rpc,
  fromBlock,
  toBlock,
  onProgress = () => {},
  pool = {},
) {
  const result = await readEvents(
    rpc,
    fromBlock,
    toBlock,
    onProgress,
    [UNSHIELD_TOPIC],
    foldUnshieldLogs,
    pool,
  );
  return result.deposits;
}

async function readEvents(rpc, fromBlock, toBlock, onProgress, topics, fold, pool = {}) {
  const times = new Map(),
    deposits = [];
  let removedInternal = 0;
  async function readRange(start, end, out) {
    if (failed) throw failed;
    let logs;
    try {
      logs = await rpc("eth_getLogs", [
        {
          address: pool.proxy ?? RAILGUN_PROXY,
          topics: [topics],
          fromBlock: hex(start),
          toBlock: hex(end),
        },
      ]);
    } catch (error) {
      // Providers have different range/result limits. Never skip a failed range.
      // A refusal can be a range limit or a rate limit. Split, but never below
      // minRange: past that point, more calls only make a rate limit worse.
      if (end - start + 1 <= minRange) throw (failed ||= error);
      const middle = Math.floor((start + end) / 2);
      size = Math.min(size, Math.max(minRange, middle - start + 1));
      await readRange(start, middle, out);
      await readRange(middle + 1, end, out);
      return;
    }
    if (!Array.isArray(logs)) throw Error("Invalid Ethereum log response.");
    for (const l of logs) {
      const block = Number(l.blockNumber);
      if (block < start || block > end)
        throw Error(`RPC returned a log from block ${block}, outside the requested range ${start}–${end}.`);
      if (l.blockTimestamp != null) {
        const time = Number(l.blockTimestamp);
        if (!Number.isSafeInteger(time) || time <= 0)
          throw Error("Invalid log timestamp.");
        if (times.has(block) && times.get(block) !== time)
          throw Error("Inconsistent log timestamps.");
        times.set(block, time);
      }
    }
    const folded = fold(logs, pool);
    removedInternal += folded.removedInternal;
    const missing = [...new Set(folded.kept.map((r) => r.block))].filter(
      (n) => !times.has(n),
    );
    for (let i = 0; i < missing.length; i += 8)
      await Promise.all(
        missing.slice(i, i + 8).map(async (block) => {
          const b = await rpc("eth_getBlockByNumber", [hex(block), false]);
          if (
            !b ||
            !Number.isSafeInteger(Number(b.timestamp)) ||
            Number(b.timestamp) <= 0
          )
            throw Error("Missing block timestamp.");
          times.set(block, Number(b.timestamp));
        }),
      );
    out.push(...folded.kept.map((d) => ({ ...d, time: times.get(d.block) })));
    onProgress(
      `Read blocks ${start}–${end}: ${folded.kept.length} transactions.`,
    );
  }
  // Workers read ranges in parallel (pool.concurrency). After a split, later ranges
  // use the smaller size that worked. Results keep block order.
  let size = pool.rangeSize ?? 200000,
    next = fromBlock;
  const minRange = pool.minRange ?? 1000;
  let failed = null; // the first final error stops every worker
  const parts = [];
  async function worker() {
    while (next <= toBlock) {
      const start = next,
        end = Math.min(toBlock, start + size - 1),
        out = [];
      next = end + 1;
      parts.push([start, out]);
      await readRange(start, end, out);
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, pool.concurrency ?? 1) }, worker));
  parts.sort((a, b) => a[0] - b[0]);
  for (const [, out] of parts) deposits.push(...out);
  return { deposits, removedInternal };
}
