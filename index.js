import { Connection, PublicKey } from "@solana/web3.js";
import fetch from "node-fetch";

// ===== CONFIG =====
const RPC = "https://api.mainnet-beta.solana.com"; // Solana RPC

// 🔹 ENTER YOUR TELEGRAM INFO HERE
const TELEGRAM_TOKEN = "YOUR_BOT_TOKEN";
const TELEGRAM_CHAT_ID = "YOUR_CHAT_ID";

const CHECK_INTERVAL = 5 * 60 * 1000; // 5 minutes
const MIN_SCORE = 70; // alert only if score >= this
const MAX_RESULTS = 10;
const SUSPICIOUS_HOLDER_PERCENT = 30; // flag if one holder >30%
const LOW_VOLUME_THRESHOLD = 1000; // USD

// ===== SOLANA CONNECTION FIXED FOR V0 TX =====
const conn = new Connection(RPC, { 
  commitment: "confirmed",
  maxSupportedTransactionVersion: 0
});

let seen = new Set();
let alertedCount = 0;

// ===== TELEGRAM BOT =====
async function sendTelegram(message) {
  if (!TELEGRAM_TOKEN || !TELEGRAM_CHAT_ID) return;
  try {
    await fetch(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: TELEGRAM_CHAT_ID,
        text: message,
        parse_mode: "Markdown"
      })
    });
    console.log("✅ Telegram alert sent");
  } catch (err) {
    console.error("Telegram error:", err.message);
  }
}

// ===== TOKEN INFO =====
async function getMintInfo(mintPk) {
  try {
    const mintInfo = await conn.getParsedAccountInfo(mintPk);
    if (!mintInfo.value) return null;
    const info = mintInfo.value.data.parsed.info;
    return {
      mintAuthority: info.mintAuthority,
      freezeAuthority: info.freezeAuthority,
      supply: Number(info.supply),
      decimals: info.decimals
    };
  } catch {
    return null;
  }
}

function calcRiskScore(mint) {
  let score = 100;
  const notes = [];
  if (mint.mintAuthority) { notes.push("⚠️ Mint authority present"); score -= 40; }
  else notes.push("✅ Mint authority renounced");
  if (mint.freezeAuthority) { notes.push("⚠️ Freeze authority present"); score -= 10; }
  else notes.push("✅ No freeze authority");
  if (mint.supply === 0) { notes.push("⚠️ Supply is zero"); score -= 10; }
  return { score: Math.max(0, Math.min(100, score)), notes };
}

// ===== LIQUIDITY & VOLUME CHECK =====
async function hasLiquidity(mintAddr) {
  try {
    const resp = await fetch(`https://api.jup.ag/price/v2?ids=${mintAddr}`);
    const data = await resp.json();
    return !!data.data[mintAddr];
  } catch { return false; }
}

async function getVolume(mintAddr) {
  try {
    const resp = await fetch(`https://api.coingecko.com/api/v3/coins/solana/contract/${mintAddr}`);
    const data = await resp.json();
    return data.market_data?.total_volume?.usd || 0;
  } catch { return 0; }
}

// ===== TOP HOLDERS =====
async function getTopHolders(mintAddr) {
  try {
    const resp = await fetch(`https://public-api.solscan.io/token/holders?token=${mintAddr}&limit=5`);
    const data = await resp.json();
    if (!data.data) return [];
    return data.data.map(h => ({ owner: h.owner, percent: h.tokenPercent }));
  } catch { return []; }
}

// ===== RECENT TOKENS =====
async function findRecentMints(limit = MAX_RESULTS) {
  const sigs = await conn.getSignaturesForAddress(
    new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"),
    { limit: 100 }
  );
  const newMints = [];
  for (const s of sigs) {
    const tx = await conn.getParsedTransaction(s.signature, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0
    });
    if (!tx) continue;
    for (const ix of tx.transaction.message.instructions) {
      if (ix.program === "system" && ix.parsed?.type === "createAccount") {
        const mintAddr = ix.parsed.info.newAccount;
        if (!seen.has(mintAddr)) {
          seen.add(mintAddr);
          newMints.push({ mintAddr, timestamp: s.blockTime || Date.now() });
        }
      }
    }
  }
  return newMints.slice(0, limit);
}

// ===== MAIN LOOP =====
async function scan() {
  console.log(`🔍 Scanning for new tokens... (${new Date().toLocaleTimeString()})`);
  try {
    const mints = await findRecentMints();
    for (const { mintAddr, timestamp } of mints) {
      try {
        const mint = await getMintInfo(new PublicKey(mintAddr));
        if (!mint) continue;

        const { score, notes } = calcRiskScore(mint);
        const liquid = await hasLiquidity(mintAddr);
        const volume = await getVolume(mintAddr);
        const holders = await getTopHolders(mintAddr);

        // Check for suspicious conditions
        const suspiciousHolder = holders.some(h => h.percent > SUSPICIOUS_HOLDER_PERCENT);
        const lowVolume = volume < LOW_VOLUME_THRESHOLD;
        const mintAuthorityRisk = !!mint.mintAuthority;

        const isSuspicious = suspiciousHolder || lowVolume || mintAuthorityRisk || !liquid;

        alertedCount++;
        const holderList = holders.length ? holders.map(h => `${h.owner} (${h.percent.toFixed(2)}%)`).join("\n") : "N/A";

        const msg = `
${isSuspicious ? "⚠️ *Suspicious Token Alert*" : "🪙 *New Solana Token Detected*"}
Mint: \`${mintAddr}\`
Score: *${score}/100*
Supply: ${mint.supply}
Decimals: ${mint.decimals}
Liquidity: ${liquid ? "✅ Yes" : "❌ No"}
Volume (USD): ${volume}
Age: ${new Date(timestamp * 1000).toLocaleString()}
Top 5 Holders:
${holderList}
Alerted Tokens so far: ${alertedCount}
Notes:
${notes.join("\n")}

*DYOR – informational only, not financial advice.*
`;
        await sendTelegram(msg);
        console.log(`${isSuspicious ? "⚠️ Suspicious" : "📤 Alert"} sent for:`, mintAddr);

      } catch (err) {
        console.error("Mint check error:", err.message);
      }
    }
  } catch (err) {
    console.error("Scan error:", err.message);
  }

  setTimeout(scan, CHECK_INTERVAL);
}

scan();
