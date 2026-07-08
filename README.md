# Fathom Live — Solana Scanner (v2)

Read-only local dashboard. Pulls live pairs from DexScreener's public API, verifies
mint/freeze authority directly on-chain via Solana RPC, and — optionally — layers in
a social buzz score from LunarCrush. No wallet, no trading, no keys touching funds.

## Run it

1. Install Node.js 18+ (https://nodejs.org) if you don't have it.
2. In this folder: `npm install`
3. Then: `npm start`
4. Open http://localhost:3000

## Turning on the social layer (optional)

The "Twitter buzz" signal is powered by LunarCrush, not Twitter/X directly — X's own
API is paid-only and not something this project uses. LunarCrush aggregates social
volume/sentiment across X, Reddit, YouTube and TikTok per coin, which is a reasonable
stand-in.

1. Go to https://lunarcrush.com/developers and create a free account
2. Generate an API key
3. Run the server with the key set, e.g. on Windows (PowerShell):
   ```
   $env:LUNARCRUSH_API_KEY="your-key-here"
   npm start
   ```
   or on Mac/Linux:
   ```
   LUNARCRUSH_API_KEY=your-key-here npm start
   ```

Without a key, everything else still works — the social column just shows "—".

**Important limitation:** the match between a DexScreener pair and a LunarCrush coin
is done by ticker symbol only (e.g. "$MOON"), not by verified contract address.
Ticker collisions are extremely common in memecoins — treat a social score as
directional, not a confirmed match to that exact token.

## What's real vs heuristic

- **Real, on-chain**: mint authority revoked?, freeze authority revoked? — fetched live via Solana RPC.
- **Real, live market data**: price, 24h change, liquidity, volume — from DexScreener.
- **Real, if connected**: social buzz (Galaxy Score) from LunarCrush — symbol-matched, not contract-verified.
- **Heuristic, not verified**: the 0-100 score is a formula built for this project (liquidity +
  volume + activity + momentum + authority status + social, when available), not the same as
  any commercial product's proprietary scoring, and has no track record.
- **Not yet implemented**: liquidity-lock verification (checking whether LP tokens are
  burned/locked requires tracking the specific lock program used, which varies).

## Notes

- Uses the free public Solana RPC endpoint by default (rate-limited). Set `SOLANA_RPC`
  env var to point at a paid provider (Helius, QuickNode, etc.) if you hit limits.
- This is a scanner, not a trading bot — it doesn't touch a wallet or place orders.
