/* Public BSC data only. Signing and sending stay with the user's wallet. */
(() => {
  "use strict";

  const endpoints = new Map([
    [56, [
      "https://bsc-dataseed.bnbchain.org/",
      "https://bsc-rpc.publicnode.com/",
      "https://bsc-dataseed.defibit.io/",
      "https://bsc-dataseed.ninicoin.io/",
      "https://bsc-dataseed.nariox.org/"
    ]],
    [97, [
      "https://bsc-testnet-dataseed.bnbchain.org/",
      "https://bsc-testnet-rpc.publicnode.com/",
      "https://bsc-testnet.bnbchain.org/"
    ]]
  ]);
  const providers = new Map();
  const methods = new Set([
    "eth_chainId", "eth_blockNumber", "eth_call", "eth_getLogs",
    "eth_getTransactionReceipt", "eth_getTransactionByHash", "eth_getBlockByNumber"
  ]);
  const quantity = value => typeof value === "string" && /^0x[\da-f]+$/i.test(value);
  const sameHash = (a, b) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();

  // Multi-word results must not pass validation when a node truncates them.
  const words = new Map([
    ["getReserves()", 3], ["getStats()", 3],
    ["stakeInfo(address,uint256)", 4], ["quoteUnstake(address,uint256)", 4]
  ].map(([signature, size]) => [ethers.id(signature).slice(0, 10), size]));
  const catalog = ethers.id("catalog()").slice(0, 10);

  function validCall(data, value) {
    if (typeof value !== "string" || !/^0x[\da-f]+$/i.test(value)) return false;
    const selector = data.slice(0, 10);
    if (selector !== catalog) return value.length === 2 + 64 * (words.get(selector) || 1);
    const [prices, minted, supply] = ethers.AbiCoder.defaultAbiCoder().decode(
      ["uint256[]", "uint256[]", "uint256[]"], value
    );
    return prices.length > 0 && minted.length === prices.length && supply.length === prices.length;
  }

  function validResult({ method, params }, value, chainId) {
    switch (method) {
      case "eth_chainId": return quantity(value) && Number(value) === chainId;
      case "eth_blockNumber": return quantity(value);
      case "eth_call": return validCall(params[0].data, value);
      case "eth_getLogs": return Array.isArray(value);
      case "eth_getTransactionReceipt":
        return value === null || (sameHash(value?.transactionHash, params[0]) &&
          quantity(value.blockNumber) && ["0x0", "0x1"].includes(value.status) && Array.isArray(value.logs));
      case "eth_getTransactionByHash": return sameHash(value?.hash, params[0]);
      case "eth_getBlockByNumber":
        return quantity(value?.number) && BigInt(value.number) === BigInt(params[0]) && quantity(value.timestamp);
      default: return false;
    }
  }

  function verifiedReplies(batch, replies, chainId) {
    if (!Array.isArray(replies) || replies.length !== batch.length) return null;
    const byId = new Map(replies.map(r => [r?.id, r]));
    if (byId.size !== batch.length) return null;
    const ordered = [];
    for (const request of batch) {
      const r = byId.get(request.id);
      if (r?.jsonrpc !== "2.0" || ("result" in r) === ("error" in r)) return null;
      if ("error" in r) {
        // A contract rejection is final. A node failure or rate limit is not.
        if (request.method !== "eth_call" || !Number.isInteger(r.error?.code) ||
            typeof r.error.message !== "string" ||
            !(r.error.code === 3 || /\brevert(ed)?\b/i.test(r.error.message))) return null;
      } else if (!validResult(request, r.result, chainId)) return null;
      ordered.push(r);
    }
    return ordered;
  }

  function provider(chainId, history = false) {
    // Keep history queries separate: many public nodes disable eth_getLogs.
    const key = history ? "logs-" + chainId : chainId;
    if (providers.has(key)) return providers.get(key);
    const urls = history && chainId === 56
      ? ["https://bsc-rpc.publicnode.com/", "https://bsc.publicnode.com/", "https://rpc-bnb.blockmachine.io/"]
      : endpoints.get(chainId);
    if (!urls) throw new Error("Unsupported BSC network");
    const network = ethers.Network.from(chainId);
    let preferred = urls[0];

    class ReadProvider extends ethers.JsonRpcProvider {
      async send(method, params) {
        if (!methods.has(method)) throw new Error("Read-only RPC");
        return super.send(method, params);
      }

      async _send(payload) {
        const requests = Array.isArray(payload) ? payload : [payload];
        if (!requests.every(r => methods.has(r.method))) throw new Error("Read-only RPC");
        // Verify the network on every response, including after failover.
        const id = Math.max(...requests.map(r => r.id)) + 1;
        const batch = [...requests, { jsonrpc: "2.0", id, method: "eth_chainId", params: [] }];
        const body = JSON.stringify(batch);
        const first = preferred;
        for (const url of [first, ...urls.filter(u => u !== first)]) {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 4000);
          try {
            const response = await fetch(url, {
              method: "POST", headers: { "Content-Type": "application/json" }, body,
              signal: controller.signal, credentials: "omit", referrerPolicy: "no-referrer"
            });
            if (!response.ok) continue;
            const answers = verifiedReplies(batch, await response.json(), chainId);
            if (!answers) continue;
            // A node may lag behind a confirmed purchase. Poll another one next time.
            const pending = requests.some((q, i) => q.method === "eth_getTransactionReceipt" && answers[i].result === null);
            preferred = pending ? urls[(urls.indexOf(url) + 1) % urls.length] : url;
            return answers.slice(0, -1);
          } catch (error) {
            // Network, timeout or malformed JSON. Try the next endpoint.
          } finally {
            clearTimeout(timer);
          }
        }
        throw Object.assign(new Error("BSC data temporarily unavailable"), { code: "READ_UNAVAILABLE" });
      }
    }

    const instance = new ReadProvider(preferred, network, {
      staticNetwork: network, batchMaxCount: 20, cacheTimeout: -1
    });
    providers.set(key, instance);
    return instance;
  }

  // Coalesce overlapping refreshes. Only repeat read-only UI work, never wallet actions.
  function recover(load, onError) {
    let running = null;
    let timer = null;
    let delay = 3000;
    function refresh(force = false) {
      // A wallet switch while loading needs a fresh read for the new account.
      if (running) return force === true ? running.then(() => refresh()) : running;
      clearTimeout(timer);
      window.removeEventListener("online", refresh);
      running = Promise.resolve().then(load).then(() => {
        delay = 3000;
        return true;
      }).catch(error => {
        const retry = error?.code === "READ_UNAVAILABLE";
        if (retry) {
          timer = setTimeout(refresh, delay);
          delay = Math.min(delay * 2, 30000);
          window.addEventListener("online", refresh, { once: true });
        }
        onError(error, retry);
        return false;
      }).finally(() => { running = null; });
      return running;
    }
    return refresh;
  }

  window.IBITI_RPC = Object.freeze({ provider, recover });
})();
