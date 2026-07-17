'use strict';

const botManager = require('../minecraft/BotManager');
const behaviors = require('../minecraft/behaviors');
const antiAfkManager = require('../minecraft/AntiAfkManager');
const actions = require('../minecraft/actions');
const notifications = require('../handlers/notificationHandler');
const statsHandler = require('../handlers/statsHandler');
const config = require('../config');
const { playersDB, activationsDB } = require('../database');
const logger = require('../utils/logger');

const DEATH_PATTERNS = [
  / was slain by /i,
  / was shot by /i,
  / was killed by /i,
  / died/i,
  / drowned/i,
  / blew up/i,
  / fell /i,
  / burned to death/i,
  / was burnt/i,
  / withered away/i,
  / starved to death/i,
  / suffocated/i,
];

let lastKnownServerUp = null;

/**
 * إذا كان نظام التفعيل مفعّلاً وخيار "اطرد غير المفعّلين" مفعّل في الإعدادات،
 * يتحقق من وجود اللاعب ضمن قائمة المفعّلين (activationsDB) ويطرده إن لم يكن كذلك.
 * لا يلمس أي أوامر Discord؛ يستخدم نفس actions.kickPlayer المستخدمة في أمر /اطرد.
 */
async function maybeKickUnactivatedPlayer(username) {
  if (!config.activation?.enabled || !config.activation?.kickUnactivated) return;

  try {
    const record = await activationsDB.get(`mc:${username.toLowerCase()}`);
    const isApproved = record && record.status === 'approved';
    if (isApproved) return;

    const delayMs = (config.activation?.kickDelaySeconds ?? 5) * 1000;
    setTimeout(() => {
      try {
        actions.kickPlayer(botManager, username, 'يجب طلب التفعيل من ديسكورد أولاً');
        logger.info('minecraft', `تم طرد اللاعب ${username} تلقائيًا لعدم التفعيل`);
      } catch (err) {
        logger.error('error', `فشل طرد اللاعب غير المفعّل (${username}): ${err.message}`);
      }
    }, delayMs);
  } catch (err) {
    logger.error('error', `خطأ أثناء التحقق من تفعيل اللاعب ${username}: ${err.message}`);
  }
}

function registerMinecraftEvents(discordClient) {
  botManager.attachBehaviors(behaviors);
  botManager.attachAntiAfk(antiAfkManager);

  botManager.on('spawn', async () => {
    logger.info('minecraft', 'حدث Spawn: البوت جاهز داخل العالم');
    await notifications.botConnected(discordClient);
    await statsHandler.updateStatsMessage(discordClient);

    if (lastKnownServerUp === false) {
      await notifications.serverRestarted(discordClient);
    }
    lastKnownServerUp = true;
  });

  botManager.on('disconnected', async (reason) => {
    await notifications.botDisconnected(discordClient, reason);
    await statsHandler.updateStatsMessage(discordClient);
  });

  botManager.on('kicked', async (reason) => {
    await notifications.botDisconnected(discordClient, JSON.stringify(reason));
    await statsHandler.updateStatsMessage(discordClient);
  });

  botManager.on('reconnecting', async (attempt) => {
    await notifications.botReconnecting(discordClient, attempt);
  });

  botManager.on('error', async () => {
    await statsHandler.updateStatsMessage(discordClient);
  });

  botManager.on('playerJoined', async (player) => {
    await playersDB.update(player.username, (current) => ({
      ...(current || {}),
      username: player.username,
      lastJoin: new Date().toISOString(),
      status: 'online',
    }));
    await notifications.playerJoined(discordClient, player.username);
    await statsHandler.updateStatsMessage(discordClient);

    await maybeKickUnactivatedPlayer(player.username);
  });

  botManager.on('playerLeft', async (player) => {
    await playersDB.update(player.username, (current) => ({
      ...(current || {}),
      username: player.username,
      lastLeave: new Date().toISOString(),
      status: 'offline',
    }));
    await notifications.playerLeft(discordClient, player.username);
    await statsHandler.updateStatsMessage(discordClient);
  });

  botManager.on('serverMessage', async (text) => {
    if (DEATH_PATTERNS.some((pattern) => pattern.test(text))) {
      const username = text.split(' ')[0];
      if (username) {
        await notifications.playerDeath(discordClient, username, null);
      }
    }
  });
}

module.exports = { registerMinecraftEvents };
