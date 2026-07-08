import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import { Connection, PublicKey } from "@solana/web3.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.static(path.join(__dirname, "public")));

// ---------- on-chain safety (Solana RPC) ----------
const RPC_URL = process.env.SOLANA_RPC || "https://api.mainnet-beta.solana.com";
const connection = new Connection(RPC_URL, "confirmed");

const mintCache = new Map();
const CACHE_TTL_MS = 10 * 60 * 1000;

async function getMintSafety(address) {
  const cached = mintCache.get(address);
  if (cached && Date.now() - cached.checkedAt < CACHE_TTL_MS) return cached.data;
  try {
    const info = await connection.getParsedAccountInfo(new PublicKey(address));
    const parsed = info.value?.data?.parsed?.info;
    const data = parsed
      ? {
          mintAuthorityRevoked: parsed.mintAuthority === null,
          freezeAuthorityRevoked: parsed.freezeAuthority === null,
          verified: true,
        }
      : { mintAuthorityRevoked: null, freezeAuthorityRevoked: null, verified: false };
    mintCache.set(address, { data, checkedAt: Date.now() });
    return data;
  } catch {
    return { mintAuthorityRevoked: null, freezeAuthorityRevoked: null, verified: false };
  }
}

async function withConcurrencyLimit(items, limit, fn) {
  const results = new Array(items.length);
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const idx = i++;
      results[idx] = await fn(items[idx]);
    }
  }
  await Promise.all(Array.from({ length: limit }, worker));
  return results;
}

// ---------- social signal (LunarCrush, optional) ----------
// Requires a free LunarCrush API key (lunarcrush.com/developers) set as
// LUNARCRUSH_API_KEY. Without one, the social column just shows "—" —
// everything else keeps working normally.
const LUNARCRUSH_KEY = process.env.LUNARCRUSH_API_KEY || "";
let socialCache = { data: new Map(), fetchedAt: 0 };
const SOCIAL_TTL_MS = 5 * 60 * 1000;

async function getSocialMap() {
  if (!LUNARCRUSH_KEY) return new Map();
  if (Date.now() - socialCache.fetchedAt < SOCIAL_TTL_MS) return socialCache.data;
  try {
    const r = await fetch("https://lunarcrush.com/api4/public/coins/list/v1", {
      headers: { Authorization: `Bearer ${LUNARCRUSH_KEY}` },
    });
    if (!r.ok) return socialCache.data;
    const body = await r.json();
    const map = new Map();
    for (const coin of body.data ?? []) {
      if (!coin.symbol) continue;
      // Ticker symbols collide across chains constantly (e.g. many unrelated
      // tokens all call themselves $MOON) — this match is best-effort by
      // symbol only, not a verified match to this exact contract.
      map.set(coin.symbol.toUpperCase(), {
        galaxyScore: coin.galaxy_score ?? null,
        socialVolume24h: coin.social_volume_24h ?? null,
        sentiment: coin.sentiment ?? null,
      });
    }
    socialCache = { data: map, fetchedAt: Date.now() };
    return map;
  } catch {
    return socialCache.data;
  }
}

// ---------- token discovery (DexScreener, no key needed) ----------
const QUERIES = [
  "solana", "sol meme", "pump", "bonk", "wif", "cat", "dog", "inu",
  "moon", "based", "ai agent", "gem", "new", "frog", "pepe",
];

async function fetchDiscoveryAddresses() {
  const addrs = new Set();
  const endpoints = [
    "https://api.dexscreener.com/token-profiles/latest/v1",
    "https://api.dexscreener.com/token-boosts/latest/v1",
  ];
  for (const url of endpoints) {
    try {
      const r = await fetch(url);
      if (!r.ok) continue;
      const data = await r.json();
      for (const item of Array.isArray(data) ? data : []) {
        if (item.chainId === "solana" && item.tokenAddress) addrs.add(item.tokenAddress);
      }
    } catch {
      // best-effort
    }
  }
  return Array.from(addrs);
}

async function fetchPairsForAddresses(addresses) {
  const pairs = [];
  for (let i = 0; i < addresses.length; i += 30) {
    const batch = addresses.slice(i, i + 30).join(",");
    try {
      const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${batch}`);
      if (!r.ok) continue;
      const data = await r.json();
      for (const pair of data.pairs ?? []) {
        if (pair.chainId === "solana") pairs.push(pair);
      }
    } catch {
      // best-effort
    }
  }
  return pairs;
}

// ---------- scoring ----------
function heuristicScore(pair, mintSafety, social) {
  const liquidityUsd = pair.liquidity?.usd ?? 0;
  const vol24h = pair.volume?.h24 ?? 0;
  const txns24h = (pair.txns?.h24?.buys ?? 0) + (pair.txns?.h24?.sells ?? 0);
  const priceChange24h = pair.priceChange?.h24 ?? 0;

  const liqScore = Math.min(1, liquidityUsd / 200000);
  const volScore = Math.min(1, vol24h / 500000);
  const txScore = Math.min(1, txns24h / 2000);
  const momentum = Math.max(0, Math.min(1, (priceChange24h + 50) / 150));
  const marketBlend = liqScore * 0.35 + volScore * 0.3 + txScore * 0.2 + momentum * 0.15;

  let authorityBlend = 0.5;
  if (mintSafety.verified) {
    authorityBlend =
      (mintSafety.mintAuthorityRevoked ? 0.6 : 0) + (mintSafety.freezeAuthorityRevoked ? 0.4 : 0);
  }

  // Social is a light-touch nudge (10% of score), not a dominant factor —
  // symbol-only matching means it's directional, not certain.
  let socialBlend = 0.5;
  if (social && social.galaxyScore !== null) {
    socialBlend = Math.min(1, social.galaxyScore / 100);
  }

  const hasSocial = social && social.galaxyScore !== null;
  const weights = hasSocial
    ? { market: 0.7, authority: 0.2, social: 0.1 }
    : { market: 0.8, authority: 0.2, social: 0 };

  const blended =
    marketBlend * weights.market + authorityBlend * weights.authority + socialBlend * weights.social;
  return Math.round(blended * 100);
}

function riskFlags(pair, mintSafety) {
  const flags = [];
  const liquidityUsd = pair.liquidity?.usd ?? 0;
  const priceChange24h = pair.priceChange?.h24 ?? 0;
  const txns24h = (pair.txns?.h24?.buys ?? 0) + (pair.txns?.h24?.sells ?? 0);

  if (liquidityUsd < 5000) flags.push("thin liquidity");
  if (priceChange24h > 400) flags.push("parabolic move");
  if (priceChange24h < -60) flags.push("sharp dump");
  if (txns24h < 20) flags.push("low activity");

  if (!mintSafety.verified) flags.push("authority unverified");
  else {
    if (!mintSafety.mintAuthorityRevoked) flags.push("mint authority active");
    if (!mintSafety.freezeAuthorityRevoked) flags.push("freeze authority active");
  }

  return flags;
}

app.get("/api/tokens", async (req, res) => {
  try {
    const results = new Map();

    for (const q of QUERIES) {
      const r = await fetch(`https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(q)}`);
      if (!r.ok) continue;
      const data = await r.json();
      for (const pair of data.pairs ?? []) {
        if (pair.chainId !== "solana") continue;
        if (!pair.pairAddress) continue;
        results.set(pair.pairAddress, pair);
      }
    }

    const discoveryAddresses = await fetchDiscoveryAddresses();
    const discoveryPairs = await fetchPairsForAddresses(discoveryAddresses);
    for (const pair of discoveryPairs) {
      if (!pair.pairAddress) continue;
      results.set(pair.pairAddress, pair);
    }

    const candidates = Array.from(results.values()).slice(0, 150);
    const socialMap = await getSocialMap();

    const tokens = await withConcurrencyLimit(candidates, 10, async (pair) => {
      const mintSafety = pair.baseToken?.address
        ? await getMintSafety(pair.baseToken.address)
        : { verified: false, mintAuthorityRevoked: null, freezeAuthorityRevoked: null };

      const social = pair.baseToken?.symbol
        ? socialMap.get(pair.baseToken.symbol.toUpperCase()) ?? null
        : null;

      return {
        symbol: pair.baseToken?.symbol ?? "?",
        name: pair.baseToken?.name ?? "unknown",
        address: pair.baseToken?.address,
        priceUsd: pair.priceUsd,
        priceChange24h: pair.priceChange?.h24 ?? 0,
        liquidityUsd: pair.liquidity?.usd ?? 0,
        volume24h: pair.volume?.h24 ?? 0,
        fdv: pair.fdv ?? null,
        dexUrl: pair.url,
        mintAuthorityRevoked: mintSafety.mintAuthorityRevoked,
        freezeAuthorityRevoked: mintSafety.freezeAuthorityRevoked,
        authorityVerified: mintSafety.verified,
        galaxyScore: social?.galaxyScore ?? null,
        socialVolume24h: social?.socialVolume24h ?? null,
        score: heuristicScore(pair, mintSafety, social),
        flags: riskFlags(pair, mintSafety),
      };
    });

    tokens.sort((a, b) => b.score - a.score);

    res.json({
      updatedAt: new Date().toISOString(),
      socialEnabled: Boolean(LUNARCRUSH_KEY),
      tokens: tokens.slice(0, 150),
    });
  } catch (err) {
    console.error(err);
    res.status(502).json({ error: "Failed to reach DexScreener", detail: String(err) });
  }
});

app.listen(PORT, () => {
  console.log(`Fathom live dashboard running at http://localhost:${PORT}`);
});
