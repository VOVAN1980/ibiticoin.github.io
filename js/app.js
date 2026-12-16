/* IBITIcoin Shop App (classic script, uses ethers UMD) */
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const isAddr = (a) => typeof a === "string" && /^0x[a-fA-F0-9]{40}$/.test(a);

  // ===== toast (NO alerts; auto-create element if missing) =====
  function ensureToastEl() {
    let el = $("toast");
    if (el) return el;

    el = document.createElement("div");
    el.id = "toast";
    el.style.cssText =
      "position:fixed;left:50%;bottom:18px;transform:translateX(-50%);" +
      "z-index:1000000;background:rgba(0,0,0,0.86);color:#fff;" +
      "padding:10px 14px;border-radius:12px;font-family:system-ui,-apple-system,Segoe UI,Roboto,Arial;" +
      "font-weight:700;font-size:13px;max-width:min(92vw,520px);" +
      "text-align:center;box-shadow:0 12px 40px rgba(0,0,0,0.35);" +
      "opacity:0;pointer-events:none;transition:opacity .18s ease;";
    document.body.appendChild(el);
    return el;
  }

  let toastTimer = null;
  function toast(msg, ms = 2200) {
    const el = ensureToastEl();
    el.textContent = String(msg || "");
    el.style.opacity = "1";
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.style.opacity = "0"; }, ms);
  }

  // ===== referral unlock storage =====
  const LS_PREFIX = "ibiti_promo_purchased_v1";
  function lsKey(chainIdDec, account) {
    return `${LS_PREFIX}:${chainIdDec}:${String(account || "").toLowerCase()}`;
  }

  function setReferralUnlocked(unlocked) {
    const locked = $("refLocked");
    const unlockedBox = $("refUnlocked");
    if (locked) locked.classList.toggle("hidden", !!unlocked);
    if (unlockedBox) unlockedBox.classList.toggle("hidden", !unlocked);
  }

  function setPurchaseEnabled(enabled) {
    const ids = ["promoBuyButton", "buyPancakeBtn"];
    ids.forEach((id) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.disabled = !enabled;
      el.classList.toggle("btn-disabled", !enabled);
      el.title = enabled ? "" : "Connect wallet first";
    });
  }

  async function hasConnectedAccount() {
    if (!window.ibitiWallet()) return false;
    const accs = await window.ibitiWallet().request({ method: "eth_accounts" });
    return !!(accs && accs[0]);
  }

  // ===== ABI =====
  const ERC20_ABI = [
    "function decimals() view returns (uint8)",
    "function symbol() view returns (string)",
    "function balanceOf(address) view returns (uint256)",
    "function allowance(address owner, address spender) view returns (uint256)",
    "function approve(address spender, uint256 value) returns (bool)"
  ];

  // PromoRouter ABI (only what we use)
  const PROMO_ABI = [
    "function promoActive() view returns (bool)",
    "function promoEndTime() view returns (uint256)",
    "function bonusBps() view returns (uint256)",
    "function minPaymentAmount() view returns (uint256)",
    "function getStats() view returns (uint256 bonusPoolTotal, uint256 bonusSpent, uint256 refSpent)",
    "function poolRemaining() view returns (uint256)",
    "function quoteBoughtAmount(uint256) view returns (uint256)",
    "function buyWithReferral(uint256 paymentAmount, address referrer, uint256 minIbitiOut) external",
    "error Slippage(uint256 bought, uint256 minOut)"
  ];

  // Pancake/Uniswap v2 router (quote only)
  function net() {
    return window.IBITI_CONFIG.getNet();
  }

  function setNetBadge() {
    const badge = $("netBadge");
    if (!badge) return;

    const k = net().key;
    badge.style.display = "inline-block";
    badge.textContent = (k === "testnet") ? "TESTNET MODE" : "MAINNET MODE";

    if (k === "testnet") {
      badge.style.color = "#8bd3ff";
      badge.style.borderColor = "rgba(139, 211, 255, 0.35)";
      badge.style.background = "rgba(0,0,0,0.55)";
    } else {
      badge.style.color = "#7CFFB2";
      badge.style.borderColor = "rgba(124, 255, 178, 0.35)";
      badge.style.background = "rgba(0,0,0,0.55)";
    }
  }

  function fmt(n, decimals = 8, maxFrac = 8) {
    const f = Number(ethers.formatUnits(n, decimals));
    if (!Number.isFinite(f)) return "—";
    return f.toLocaleString(undefined, { maximumFractionDigits: maxFrac });
  }

  function nowStr() {
    const d = new Date();
    const pad = (x) => String(x).padStart(2, "0");
    return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  // ===== referral capture (session) =====
  function currentRefParam() {
    const url = new URL(window.location.href);
    const r = (url.searchParams.get("ref") || "").trim();
    return isAddr(r) ? r : null;
  }

  const REF_KEY = "ibiti_referrer";
  function storeRef(ref) { try { if (ref && isAddr(ref)) sessionStorage.setItem(REF_KEY, ref); } catch (_) {} }
  function loadStoredRef() { try { const v = (sessionStorage.getItem(REF_KEY) || "").trim(); return isAddr(v) ? v : null; } catch (_) { return null; } }
  function captureIncomingRef() { const r = currentRefParam(); if (r) storeRef(r); }

  function getActiveReferrer(buyerAddr) {
    let ref = currentRefParam() || loadStoredRef();
    if (!ref) return null;
    if (buyerAddr && String(ref).toLowerCase() === String(buyerAddr).toLowerCase()) return null;
    return ref;
  }

  function buildMyReferralLink(addr) {
    const url = new URL(window.location.href);
    url.searchParams.set("ref", addr);
    if (net().key === "testnet") url.searchParams.set("net", "testnet");
    else url.searchParams.delete("net");
    return url.toString();
  }

  // ===== provider helpers =====
  function getReadProvider() {
    return window.IBITI_RPC.provider(net().chainIdDec);
  }

  async function ensureChain() {
    if (!window.ibitiWallet()) throw new Error("No wallet detected (MetaMask/Trust Wallet/Binance Wallet).");
    const target = net();
    const chainId = await window.ibitiWallet().request({ method: "eth_chainId" });
    if (chainId && chainId.toLowerCase() === target.chainIdHex.toLowerCase()) return;

    try {
      await window.ibitiWallet().request({
        method: "wallet_switchEthereumChain",
        params: [{ chainId: target.chainIdHex }]
      });
    } catch (e) {
      if (e && (e.code === 4902 || String(e.message || "").includes("4902"))) {
        await window.ibitiWallet().request({
          method: "wallet_addEthereumChain",
          params: [{
            chainId: target.chainIdHex,
            chainName: target.chainName,
            rpcUrls: target.rpcUrls,
            nativeCurrency: target.nativeCurrency,
            blockExplorerUrls: target.blockExplorerUrls
          }]
        });
      } else {
        throw e;
      }
    }
  }

  async function getBrowserProviderSigner() {
    await ensureChain();
    const bp = new ethers.BrowserProvider(window.ibitiWallet());
    const signer = await bp.getSigner();
    return { bp, signer };
  }

  // ===== on-chain purchase detect (logs) =====
  let historyCursor = null;
  async function checkPurchasedOnchain(account) {
    const netCfg = net();
    if (!netCfg.promoRouter || !isAddr(netCfg.promoRouter) || !account) return false;

    const rp = window.IBITI_RPC.provider(netCfg.chainIdDec, true);
    const iface = new ethers.Interface([
      "event PromoBuy(address indexed buyer, address indexed referrer, uint256 paymentAmount, uint256 boughtAmount, uint256 bonusAmount, uint256 refAmount)"
    ]);
    const topic0 = iface.getEvent("PromoBuy").topicHash;
    const topic1 = ethers.zeroPadValue(account, 32);

    // Keep progress across outages, without sharing it between accounts.
    if (!historyCursor || historyCursor.account !== account) {
      const latest = await rp.getBlockNumber();
      if (account !== displayedAccount) return false;
      const scan = Number(netCfg.logScanBlocks || 200000);
      historyCursor = { account, next: latest, fromBlock: Math.max(0, latest - scan) };
    }
    const cursor = historyCursor;

    // Public RPCs limit the range. Search newest first, stopping on the first purchase.
    while (cursor.next >= cursor.fromBlock) {
      const logs = await rp.getLogs({
        address: netCfg.promoRouter,
        fromBlock: Math.max(cursor.fromBlock, cursor.next - 9999),
        toBlock: cursor.next,
        topics: [topic0, topic1]
      });
      if (account !== displayedAccount) return false;
      if (cursor !== historyCursor) return null;
      if (logs.length) {
        historyCursor = null;
        return true;
      }
      cursor.next -= 10000;
    }
    historyCursor = null;
    return false;
  }

  async function updateReferralUI(account, confirmed = false) {
    const netCfg = net();
    const input = $("referralLink");
    const copyBtn = $("copyMyReferralLink");
    const shareBtn = $("shareReferralLink");

    setReferralUnlocked(false);
    if (input) input.value = "";
    if (!account) return;

    let purchased = confirmed;
    if (!purchased) {
      try { purchased = localStorage.getItem(lsKey(netCfg.chainIdDec, account)) === "1"; } catch (_) {}
    }

    if (!purchased) {
      purchased = await checkPurchasedOnchain(account);
      if (account !== displayedAccount || purchased === null) return;
      if (purchased) {
        try { localStorage.setItem(lsKey(netCfg.chainIdDec, account), "1"); } catch (_) {}
      }
    }

    if (purchased) {
      setReferralUnlocked(true);
      if (input) input.value = buildMyReferralLink(account);
      if (copyBtn) copyBtn.disabled = false;
      if (shareBtn) shareBtn.disabled = false;
    } else {
      if (copyBtn) copyBtn.disabled = true;
      if (shareBtn) shareBtn.disabled = true;
    }
  }

  // ===== wallet connect =====
async function connectWallet() {
  if (!(await window.ibitiChooseWallet())) return;
  if (!window.ibitiWallet()) return;

  // ✅ Normal path (desktop MetaMask / wallet in-app browser)
  await ensureChain();

  const accounts = await window.ibitiWallet().request({ method: "eth_requestAccounts" });
  const addr = accounts && accounts[0] ? accounts[0] : null;
  if (!addr) throw new Error("No account returned by wallet.");

  await showAccount(addr);
  watchWallet();
  toast("Wallet connected.");
}

let displayedAccount = null;
const refreshBalance = window.IBITI_RPC.recover(async () => {
  const addr = displayedAccount;
  if (!addr) return;
  const token = new ethers.Contract(net().ibiti, ERC20_ABI, getReadProvider());
  const [dec, balance] = await Promise.all([token.decimals(), token.balanceOf(addr)]);
  if (addr === displayedAccount) $("ibitiBalance").textContent = `${fmt(balance, dec, 8)} IBITI`;
}, (_, retry) => {
  $("ibitiBalance").textContent = retry ? "Retrying…" : "Unavailable";
});

const refreshReferral = window.IBITI_RPC.recover(async () => {
  const account = displayedAccount;
  await updateReferralUI(account);
  if (account === displayedAccount) $("historyStatus").textContent = "";
}, (_, retry) => {
  $("historyStatus").textContent = retry ? "Checking purchases again shortly…" : "Purchase history unavailable.";
});

async function showAccount(addr) {
  const changed = addr !== displayedAccount;
  displayedAccount = addr;
  $("walletAddress").textContent = addr;
  setPurchaseEnabled(true);
  if (changed) {
    historyCursor = null;
    $("ibitiBalance").textContent = "—";
    setReferralUnlocked(false);
    $("referralLink").value = "";
  }
  refreshReferral(changed);
  await refreshBalance(changed);
}

// Сменили аккаунт или сеть в кошельке: страница сразу показывает новый аккаунт
const watchedWallets = new WeakSet();
function watchWallet() {
  const w = window.ibitiWallet();
  if (!w || typeof w.on !== "function" || watchedWallets.has(w)) return;
  watchedWallets.add(w);
  w.on("accountsChanged", (accs) => {
    if (accs && accs[0]) showAccount(accs[0]).catch(() => {});
    else location.reload();
  });
  w.on("chainChanged", () => location.reload());
}

async function addTokenToWallet() {
  // Нет кошелька: то же окно выбора, что и у Connect wallet (на телефоне — открыть в приложении кошелька)
  if (!window.ibitiWallet() && !(await window.ibitiChooseWallet())) return;

  const added = await window.ibitiWallet().request({
    method: "wallet_watchAsset",
    params: {
      type: "ERC20",
      options: {
        address: net().ibiti,
        symbol: "IBITI",
        decimals: 8,
        image: "https://www.ibiticoin.com/img/IBITI-512.png"
      }
    }
  });

  toast(added === false ? "IBITI was not added." : "IBITI added to your wallet.");
}

  // ===== stats/progress =====
  function updateProgress(percent) {
    const bar = $("salesProgress");
    const p = $("soldPercent");
    if (p) p.textContent = Number.isFinite(percent) ? `${percent.toFixed(2)}%` : "—";
    if (bar) {
      const w = Math.max(0, Math.min(100, percent || 0));
      bar.style.width = `${w}%`;
    }
  }

  const refreshStats = window.IBITI_RPC.recover(loadStats, (_, retry) => {
    $("lastUpdated").textContent = retry ? "Statistics unavailable. Retrying automatically…" : "Could not read sale statistics.";
  });

  async function loadStats() {
    setNetBadge();

    const netCfg = net();
    const setText = (id, t) => { const el = $(id); if (el) el.textContent = t; };

    if (!netCfg.promoRouter || !isAddr(netCfg.promoRouter)) {
      setText("statTotal", "—");
      setText("statSpent", "—");
      setText("statRemaining", "—");
      setText("statBonusPool", "—");
      setText("routerAddr", "(promo router not set)");
      setText("lastUpdated", "Promo router is not set for this network yet.");
      updateProgress(NaN);
      return;
    }

    const rp = getReadProvider();
    const promo = new ethers.Contract(netCfg.promoRouter, PROMO_ABI, rp);
    const ibiti = new ethers.Contract(netCfg.ibiti, ERC20_ABI, rp);

    const usdt = new ethers.Contract(netCfg.usdt, ERC20_ABI, rp);
    const [ibitiDec, routerBal, stats, remaining, active, bonusBps, minPay, usdtDec] = await Promise.all([
      ibiti.decimals(), ibiti.balanceOf(netCfg.promoRouter), promo.getStats(), promo.poolRemaining(),
      promo.promoActive(), promo.bonusBps(), promo.minPaymentAmount(), usdt.decimals()
    ]);
    const bonusPoolTotal = stats[0];
    const bonusSpent = stats[1];
    const refSpent = stats[2];
    const spentTotal = bonusSpent + refSpent;

    let pct = NaN;
    if (bonusPoolTotal > 0n) {
      const pct100 = (spentTotal * 10000n) / bonusPoolTotal;
      pct = Number(pct100) / 100;
    }
    updateProgress(pct);

    setText("statTotal", `${fmt(routerBal, ibitiDec, 8)} IBITI`);
    setText("statSpent", `${fmt(spentTotal, ibitiDec, 8)} IBITI`);
    setText("statRemaining", `${fmt(remaining, ibitiDec, 8)} IBITI`);
    setText("statBonusPool", `${fmt(bonusPoolTotal, ibitiDec, 8)} IBITI`);

    setText("routerAddr", netCfg.promoRouter);
    setText("lastUpdated", `Updated: ${nowStr()}`);

    const infoEl = $("minPayInfo");
    if (infoEl) {
      infoEl.textContent = `Min: ${fmt(minPay, usdtDec, 2)} USDT · Bonus: ${(Number(bonusBps) / 100).toFixed(2)}% · Active: ${active}`;
    }
  }

  function isSlippageError(e) {
    if (e?.revert?.name === "Slippage") return true;
    try {
      const data = e?.data || e?.info?.error?.data;
      const raw = typeof data === "string" ? data : data?.data;
      return !!raw && new ethers.Interface(PROMO_ABI).parseError(raw)?.name === "Slippage";
    } catch (_) {
      return false;
    }
  }

  // ===== BUY PROMO =====
  async function buyPromo() {
    const netCfg = net();
    if (!netCfg.promoRouter || !isAddr(netCfg.promoRouter)) {
      throw new Error("Promo router not set on this network.");
    }

    const amtEl = $("promoUsdtAmount");
    const amtStr = amtEl ? String(amtEl.value || "").trim() : "";
    if (!/^\d+$/.test(amtStr)) throw new Error("Please enter a whole number (10–100).");

    const amtNum = parseInt(amtStr, 10);
    if (!Number.isFinite(amtNum) || amtNum <= 0) throw new Error("Invalid USDT amount.");
    if (amtNum < 10) throw new Error("Minimum is 10 USDT.");
    if (amtNum > 100) throw new Error("Maximum is 100 USDT.");

    const { signer } = await getBrowserProviderSigner();
    const buyerAddr = await signer.getAddress();
    const ref = getActiveReferrer(buyerAddr);

    const usdt = new ethers.Contract(netCfg.usdt, ERC20_ABI, signer);
    const usdtDec = await usdt.decimals();
    const amount = ethers.parseUnits(String(amtNum), usdtDec);

    // Хватает ли USDT: без этого кошелёк попросит разрешение, а покупка потом упадёт
    const usdtBal = await usdt.balanceOf(buyerAddr);
    if (usdtBal < amount) {
      throw new Error(`Not enough USDT: you have ${fmt(usdtBal, usdtDec, 2)}, need ${amtNum}.`);
    }

    // Цена на момент нажатия: если она вырастет до покупки, контракт её отклонит
    const promo = new ethers.Contract(netCfg.promoRouter, PROMO_ABI, signer);
    const minOut = await promo.quoteBoughtAmount(amount);

    // ✅ approve ONLY if needed (cuts confirmations)
    // Do not request approval when the wallet couldn't read the allowance.
    const allowance = await usdt.allowance(buyerAddr, netCfg.promoRouter);
    if (allowance < amount) {
      toast("Approve USDT…");
      const txA = await usdt.approve(netCfg.promoRouter, amount);
      await txA.wait();
    }

    toast("Buying with +10% bonus…");
    const txB = await promo.buyWithReferral(
      amount,
      ref ? ref : ethers.ZeroAddress,
      minOut
    );

    toast("Waiting confirmation…");
    await txB.wait();

    // show receipt in modal (ONE screen)
    try {
      const netKey = (net().key === "testnet") ? "testnet" : "mainnet";
      const url =
        `/receipt.html?net=${encodeURIComponent(netKey)}` +
        `&tx=${encodeURIComponent(txB.hash)}` +
        `&buyer=${encodeURIComponent(buyerAddr)}`;
      window.openReceiptModal && window.openReceiptModal(url);
    } catch (e) {
      console.warn("Show receipt failed:", e);
    }

    // mark referral unlocked
    try {
      try { localStorage.setItem(lsKey(netCfg.chainIdDec, buyerAddr), "1"); } catch (_) {}
      if (displayedAccount?.toLowerCase() === buyerAddr.toLowerCase()) {
        historyCursor = null;
        await updateReferralUI(displayedAccount, true);
        $("historyStatus").textContent = "";
        refreshBalance(true);
      }
    } catch (_) {}

    toast("Done!");
    // ❌ НЕ дергаем connectWallet() снова — это и давало лишние запросы/окна
    await refreshStats();
  }

  // ===== Regular buy (Pancake modal) =====
  async function openPancakeModal() {
    if (!(await hasConnectedAccount())) {
      toast("Please connect your wallet first.");
      await connectWallet();
    }

    const modal = $("pancakeModal");
    const overlay = $("pancakeOverlay");
    const link = $("pancakeOpenLink");
    const url = "https://pancakeswap.finance/swap?chain=bsc&outputCurrency=0x71b552D3503fe20610aaA470A96E1838fae8381A&inputCurrency=0x55d398326f99059fF775485246999027B3197955";

    if (link) link.href = url;
    if (overlay) overlay.classList.add("open");
    if (modal) modal.classList.add("open");
  }

  function closePancakeModal() {
    const modal = $("pancakeModal");
    if (modal) modal.classList.remove("open");
  }

  function goNftGallery() {
    const url = net().nftGalleryUrl || "nft.html";
    window.location.href = url;
  }

  async function copyMyLink() {
    const input = $("referralLink");
    const v = input ? String(input.value || "") : "";
    if (!v) return toast("Referral link is not available yet. Make your first promo purchase (>= $10) to unlock it.");
    await navigator.clipboard.writeText(v);
    toast("Copied!");
  }

  function openShareModal() {
    const overlay = $("shareOverlay");
    const modal = $("shareModal");
    if (overlay) overlay.classList.remove("hidden");
    if (modal) modal.classList.remove("hidden");
  }
  function closeShareModal() {
    const overlay = $("shareOverlay");
    const modal = $("shareModal");
    if (overlay) overlay.classList.add("hidden");
    if (modal) modal.classList.add("hidden");
  }

  async function shareLink() {
    const input = $("referralLink");
    const v = input ? String(input.value || "") : "";
    if (!v) return toast("Referral link is not available yet. Make your first promo purchase (>= $10) to unlock it.");

    if (navigator.share) {
      try {
        await navigator.share({ title: "IBITI Referral Link", url: v });
        return;
      } catch (_) {}
    }
    openShareModal();
  }

  function wire() {
    setNetBadge();
    captureIncomingRef();
    setPurchaseEnabled(false);
    setReferralUnlocked(false);

    const btnConnect = $("connectWalletBtn");
    if (btnConnect) btnConnect.addEventListener("click", () => {
      connectWallet().catch((e) => { console.error(e); toast("Connect failed."); });
    });

    const btnAdd = $("addTokenBtn");
    if (btnAdd) btnAdd.addEventListener("click", () => {
      addTokenToWallet().catch((e) => {
        console.error(e);
        if (e && e.code === 4001) return toast("Cancelled.");
        const why = String((e && (e.shortMessage || e.message)) || "").slice(0, 120);
        toast(why ? "Add token failed: " + why : "Add token failed.", 5000);
      });
    });

    const btnBuy = $("promoBuyButton");
    if (btnBuy) btnBuy.addEventListener("click", async () => {
      if (!(await hasConnectedAccount())) {
        toast("Please connect your wallet first.");
        try { await connectWallet(); } catch (e) { return; }
        if (!(await hasConnectedAccount())) return;
      }
      return buyPromo().catch((e) => {
        console.error(e);
        toast(isSlippageError(e) ? "The price has changed. Check the new price and try again." : e?.shortMessage || e?.message || "Buy failed.");
      });
    });

    const btnRefresh = $("refreshStatsBtn");
    if (btnRefresh) btnRefresh.addEventListener("click", () => {
      refreshStats();
    });

    const copyBtn = $("copyMyReferralLink");
    if (copyBtn) copyBtn.addEventListener("click", () => {
      copyMyLink().catch((e) => { console.error(e); toast("Copy failed."); });
    });

    const shareBtn = $("shareReferralLink");
    if (shareBtn) shareBtn.addEventListener("click", shareLink);

    // Share modal wiring
    const shOv = $("shareOverlay");
    const shCancel = $("shareCancelBtn");
    if (shOv) shOv.addEventListener("click", closeShareModal);
    if (shCancel) shCancel.addEventListener("click", closeShareModal);

    const shCopy = $("shareCopyBtn");
    const shTg = $("shareTgBtn");
    const shX = $("shareXBtn");
    const shFb = $("shareFbBtn");

    const getRefValue = () => {
      const input = $("referralLink");
      return input ? String(input.value || "") : "";
    };

    if (shCopy) shCopy.addEventListener("click", async () => {
      const v = getRefValue();
      if (!v) return toast("Referral link is empty.");
      await navigator.clipboard.writeText(v);
      toast("Copied!");
      closeShareModal();
    });

    if (shTg) shTg.addEventListener("click", () => {
      const v = getRefValue();
      if (!v) return toast("Referral link is empty.");
      window.open(`https://t.me/share/url?url=${encodeURIComponent(v)}`, "_blank");
      closeShareModal();
    });

    if (shX) shX.addEventListener("click", () => {
      const v = getRefValue();
      if (!v) return toast("Referral link is empty.");
      const text = "IBITI promo: +10% bonus with my referral link";
      window.open(`https://twitter.com/intent/tweet?url=${encodeURIComponent(v)}&text=${encodeURIComponent(text)}`, "_blank");
      closeShareModal();
    });

    if (shFb) shFb.addEventListener("click", () => {
      const v = getRefValue();
      if (!v) return toast("Referral link is empty.");
      window.open(`https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(v)}`, "_blank");
      closeShareModal();
    });

    const buyPancake = $("buyPancakeBtn");
    if (buyPancake) buyPancake.addEventListener("click", openPancakeModal);

    const nftBtn = $("buyNftBtn");
    if (nftBtn) nftBtn.addEventListener("click", goNftGallery);

    const closeBtn = $("pancakeCloseBtn");
    if (closeBtn) closeBtn.addEventListener("click", closePancakeModal);

    const cancelBtn = $("pancakeCancelBtn");
    if (cancelBtn) cancelBtn.addEventListener("click", closePancakeModal);

    const overlay = $("pancakeOverlay");
    if (overlay) overlay.addEventListener("click", closePancakeModal);

    // Init UI if wallet already connected (NO popups)
    window.ibitiWallet()?.request({ method: "eth_accounts" })
      .then((accs) => { if (accs && accs[0]) return showAccount(accs[0]); })
      .catch(() => {});
    watchWallet();

    refreshStats();
  }

  document.addEventListener("DOMContentLoaded", wire);

  window.connectWallet = connectWallet;
  window.IBITI_APP = {
    connectWallet,
    refreshStats,
    buyPromo,
    openPancakeModal
  };
})();
