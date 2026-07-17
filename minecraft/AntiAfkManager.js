'use strict';

const { goals } = require('mineflayer-pathfinder');
const config = require('../config');
const logger = require('../utils/logger');
const { randomInt } = require('../utils/helpers');

/**
 * نظام Anti-AFK احترافي:
 * - يحرّك البوت داخل منطقة آمنة حول نقطة انطلاقه كل 20-60 ثانية (عشوائي).
 * - يستخدم Mineflayer Pathfinder فيتجنب الجدران/العوائق تلقائيًا ويفتح الأبواب.
 * - لا يتحرك أثناء النوم.
 * - إذا تكرر طرد البوت بسبب الخمول خلال فترة قصيرة، يزيد تنوع الحركة تلقائيًا (نطاق أوسع + فواصل أقصر).
 * - لا يرسل أي رسالة أو أمر في شات ماين كرافت إطلاقًا.
 *
 * يُفعَّل/يُعطَّل بالكامل عبر config.bot.antiAfk.enabled
 */
class AntiAfkManager {
  constructor() {
    this.bot = null;
    this.botManager = null;
    this.running = false;
    this.homePos = null;
    this.timer = null;
    this.moveTimeoutHandle = null;
    this.diversify = false;
    this._recentAfkKicks = [];
  }

  isEnabled() {
    return !!(config.bot && config.bot.antiAfk && config.bot.antiAfk.enabled);
  }

  isActive() {
    return this.running;
  }

  /** يُستدعى مرة واحدة عند إقلاع البوت لربطه بأحداث الطرد/الانقطاع */
  attach(botManager) {
    this.botManager = botManager;
    botManager.on('kicked', (reason) => this._registerPossibleAfkKick(reason));
  }

  start(bot) {
    if (!this.isEnabled()) {
      logger.info('minecraft', 'نظام Anti-AFK معطّل حاليًا من الإعدادات (config.bot.antiAfk.enabled = false)');
      return;
    }
    this.bot = bot;
    this.running = true;
    this.homePos = bot.entity.position.clone();
    logger.info('minecraft', `تم تفعيل نظام Anti-AFK الاحترافي (نقطة الانطلاق: ${Math.floor(this.homePos.x)}, ${Math.floor(this.homePos.y)}, ${Math.floor(this.homePos.z)})`);
    this._scheduleNextMove();
  }

  stop() {
    this.running = false;
    this.bot = null;
    if (this.timer) clearTimeout(this.timer);
    if (this.moveTimeoutHandle) clearTimeout(this.moveTimeoutHandle);
    this.timer = null;
    this.moveTimeoutHandle = null;
  }

  /** يفحص إن كان سبب الطرد متعلقًا بالخمول (idle/AFK) ويرفع مستوى التنويع عند التكرار */
  _registerPossibleAfkKick(reason) {
    let text = '';
    try {
      text = typeof reason === 'string' ? reason : JSON.stringify(reason || {});
    } catch {
      text = String(reason);
    }

    const isIdleKick = /idle|afk|خمول/i.test(text);
    if (!isIdleKick) return;

    const now = Date.now();
    this._recentAfkKicks.push(now);

    const windowMs = (config.bot?.antiAfk?.afkKickWindowMinutes ?? 30) * 60 * 1000;
    this._recentAfkKicks = this._recentAfkKicks.filter((t) => now - t <= windowMs);

    const threshold = config.bot?.antiAfk?.afkKickThreshold ?? 2;
    if (this._recentAfkKicks.length >= threshold && !this.diversify) {
      this.diversify = true;
      logger.warn(
        'minecraft',
        `تم رصد ${this._recentAfkKicks.length} طرد بسبب الخمول خلال آخر ${config.bot?.antiAfk?.afkKickWindowMinutes ?? 30} دقيقة — سيتم تنويع نمط حركة Anti-AFK تلقائيًا ليصبح أكثر نشاطًا`
      );
    }
  }

  _scheduleNextMove() {
    if (!this.running) return;

    const cfg = config.bot?.antiAfk || {};
    let minS = cfg.minIntervalSeconds ?? 20;
    let maxS = cfg.maxIntervalSeconds ?? 60;

    if (this.diversify) {
      // فواصل أقصر وحركة أكثر تكرارًا لتفادي أي نمط متكرر يسهل رصده
      minS = Math.max(8, Math.floor(minS * 0.6));
      maxS = Math.max(minS + 5, Math.floor(maxS * 0.75));
    }

    const delayMs = randomInt(minS * 1000, maxS * 1000);
    this.timer = setTimeout(() => {
      this._tick().catch((err) => logger.debug('minecraft', `تجاهل خطأ بسيط في دورة Anti-AFK: ${err.message}`));
    }, delayMs);
  }

  async _tick() {
    if (!this.running || !this.bot) return;

    if (this.bot.isSleeping) {
      this._scheduleNextMove();
      return;
    }

    try {
      await this._moveToRandomSafeSpot();
    } catch (err) {
      logger.debug('minecraft', `تعذر تنفيذ حركة Anti-AFK: ${err.message}`);
    }

    this._scheduleNextMove();
  }

  async _moveToRandomSafeSpot() {
    const bot = this.bot;
    if (!bot || !bot.entity || !bot.pathfinder) return;

    const cfg = config.bot?.antiAfk || {};
    const baseRadius = cfg.radius ?? 12;
    const radius = this.diversify ? baseRadius * 1.5 : baseRadius;
    const anchor = this.homePos || bot.entity.position;

    const angle = Math.random() * Math.PI * 2;
    const dist = randomInt(3, Math.max(4, Math.floor(radius)));
    const targetX = Math.floor(anchor.x + Math.cos(angle) * dist);
    const targetZ = Math.floor(anchor.z + Math.sin(angle) * dist);
    const targetY = Math.floor(anchor.y);

    const goal = new goals.GoalNear(targetX, targetY, targetZ, 1);

    await new Promise((resolve) => {
      let settled = false;

      const cleanup = () => {
        bot.removeListener('goal_reached', finish);
        bot.removeListener('path_update', onPathUpdate);
        if (this.moveTimeoutHandle) {
          clearTimeout(this.moveTimeoutHandle);
          this.moveTimeoutHandle = null;
        }
      };

      const finish = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };

      const onPathUpdate = (result) => {
        // إذا تعذر إيجاد مسار (مثلاً اصطدام بجدار محيط)، نتوقف عن هذه المحاولة
        // وسيتم اختيار وجهة عشوائية جديدة تلقائيًا في الدورة القادمة
        if (result.status === 'noPath' || result.status === 'timeout') {
          finish();
        }
      };

      bot.once('goal_reached', finish);
      bot.on('path_update', onPathUpdate);

      try {
        bot.pathfinder.setGoal(goal);
      } catch {
        finish();
        return;
      }

      // مهلة أمان: لا تُبقي الحركة معلّقة أكثر من 15 ثانية
      this.moveTimeoutHandle = setTimeout(finish, 15000);
    });
  }
}

module.exports = new AntiAfkManager();
