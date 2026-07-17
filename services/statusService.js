'use strict';

const { status } = require('minecraft-server-util');
const config = require('../config');
const logger = require('../utils/logger');

const CACHE_MS = 5000; // تفادي إغراق السيرفر بطلبات حالة متكررة خلال ثوانٍ قليلة
let cached = null;
let cachedAt = 0;

function offlineResult() {
  return {
    online: false,
    playersOnline: 0,
    playersMax: 0,
    ping: null,
    version: 'غير معروف',
    motd: null,
    playerSample: [],
  };
}

/**
 * يفحص حالة سيرفر Minecraft عبر بروتوكول Server List Ping.
 * ملاحظة مهمة: بعض مزودي الاستضافة (وعلى رأسهم Aternos) قد يرفضون/يقطعون
 * طلبات Server List Ping القادمة من عناوين IP معيّنة (استضافة/VPS) بينما
 * يسمحون باتصال اللاعبين الحقيقي (Mineflayer) بلا أي مشكلة. لذلك هذه الدالة
 * لا تُستخدم بمفردها كمصدر حقيقة وحيد لحالة "Online/Offline" — راجع
 * دمجها مع botManager.isConnected في statsHandler.js
 */
async function getServerStatus() {
  const now = Date.now();
  if (cached && now - cachedAt < CACHE_MS) {
    return cached;
  }

  // نقرأ المضيف والمنفذ من config (المصدر من MC_HOST / MC_PORT في .env) في كل استدعاء
  // حتى لا نعتمد على أي قيمة مخبأة قديمة، خصوصًا أن أسيرفرات Aternos تغيّر المنفذ
  // العشوائي مع كل إعادة تشغيل للسيرفر.
  const host = config.minecraft.host;
  const port = config.minecraft.port;

  try {
    const result = await status(host, port, {
      timeout: 5000,
      enableSRV: true,
    });

    const data = {
      online: true,
      playersOnline: result.players?.online ?? 0,
      playersMax: result.players?.max ?? 0,
      ping: typeof result.roundTripLatency === 'number' ? result.roundTripLatency : null,
      version: result.version?.name || 'غير معروف',
      motd: result.motd?.clean || result.motd?.raw || null,
      playerSample: (result.players?.sample || []).map((p) => p.name),
    };

    cached = data;
    cachedAt = now;
    return data;
  } catch (err) {
    logger.debug('general', `تعذر فحص حالة السيرفر عبر Server List Ping (${host}:${port}): ${err.message}`);
    const data = offlineResult();
    cached = data;
    cachedAt = now;
    return data;
  }
}

/** يمسح الكاش فورًا — مفيد بعد إعادة اتصال يدوية أو عند الحاجة لبيانات طازجة 100% */
function invalidateCache() {
  cached = null;
  cachedAt = 0;
}

/**
 * يدمج نتيجة فحص Server List Ping مع الحالة الفعلية لاتصال Mineflayer.
 *
 * القاعدة الأساسية: إذا كان Mineflayer متصلاً فعليًا بالسيرفر (botManager.isConnected)،
 * لا يجوز أبدًا عرض "Offline" حتى لو فشل فحص الـ Server List Ping — وهذا سيناريو معروف
 * الحدوث تحديدًا مع Aternos، حيث تُحجب أحيانًا طلبات SLP القادمة من عناوين IP معيّنة
 * (استضافة/VPS) بينما يُسمح باتصال اللاعبين الحقيقي بلا مشكلة.
 * في هذه الحالة نستخدم بيانات Mineflayer الحقيقية (عدد اللاعبين المرئيين، Ping الفعلي)
 * كبديل. تُعرض "Offline" فقط إذا فشل الفحصان معًا.
 *
 * تتطلب botManager/actions كوسيطين لتفادي أي اعتماد دائري (circular dependency) بين الملفات.
 */
async function getEffectiveServerStatus(botManager, actions) {
  const slp = await getServerStatus();

  if (slp.online) return slp;
  if (!botManager || !botManager.isConnected || !botManager.bot) return slp;

  const bot = botManager.bot;
  let playersOnline = slp.playersOnline;
  let playerSample = slp.playerSample;
  try {
    playerSample = actions.getPlayerList(botManager);
    playersOnline = playerSample.length + 1; // +1 للبوت نفسه
  } catch {
    // نُبقي القيم القادمة من SLP كبديل احتياطي
  }

  return {
    online: true,
    playersOnline,
    playersMax: slp.playersMax || 0,
    ping: typeof bot.player?.ping === 'number' ? bot.player.ping : null,
    version: config.minecraft.version || slp.version || 'غير معروف',
    motd: slp.motd,
    playerSample,
  };
}

module.exports = { getServerStatus, invalidateCache, getEffectiveServerStatus };
