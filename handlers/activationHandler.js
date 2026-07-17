'use strict';

const {
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  ChannelType,
} = require('discord.js');
const config = require('../config');
const { activationsDB } = require('../database');
const { isAdmin } = require('../utils/permissions');
const logger = require('../utils/logger');

/* ==================== نافذة طلب التفعيل ==================== */

function buildActivationRequestModal() {
  const modal = new ModalBuilder().setCustomId('modal_activation_request').setTitle('طلب تفعيل');

  const username = new TextInputBuilder()
    .setCustomId('mc_username')
    .setLabel('اسم المستخدم في ماين كرافت')
    .setStyle(TextInputStyle.Short)
    .setRequired(true);

  const note = new TextInputBuilder()
    .setCustomId('note')
    .setLabel('ملاحظة (اختياري)')
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(false);

  modal.addComponents(
    new ActionRowBuilder().addComponents(username),
    new ActionRowBuilder().addComponents(note)
  );
  return modal;
}

function buildThreadControlRow() {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('activation_approve').setLabel('قبول').setEmoji('✅').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId('activation_reject').setLabel('رفض').setEmoji('❌').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId('activation_clear').setLabel('مسح المحادثة').setEmoji('🧹').setStyle(ButtonStyle.Secondary)
  );
}

/* ==================== أزرار ==================== */

async function handleActivationButton(interaction) {
  const { customId } = interaction;

  // ---------- زر "طلب تفعيل" (من لوحة/حالة السيرفر) ----------
  if (customId === 'stats_activation_request' || customId === 'panel_activation_request') {
    if (!config.activation?.enabled) {
      await interaction.reply({ content: '⚠️ نظام التفعيل غير مفعّل حاليًا.', ephemeral: true });
      return;
    }
    await interaction.showModal(buildActivationRequestModal());
    return;
  }

  // ---------- قبول / رفض الطلب (داخل الروم الخاص) ----------
  if (customId === 'activation_approve' || customId === 'activation_reject') {
    if (!isAdmin(interaction)) {
      await interaction.reply({ content: '⛔ لا تملك صلاحية الرد على طلبات التفعيل.', ephemeral: true });
      return;
    }

    const approve = customId === 'activation_approve';
    const threadId = interaction.channel?.id;
    const record = await activationsDB.get(threadId);

    if (!record) {
      await interaction.reply({ content: '⚠️ لم يتم العثور على بيانات هذا الطلب في هذا الروم.', ephemeral: true });
      return;
    }

    record.status = approve ? 'approved' : 'rejected';
    record.decidedBy = interaction.user.id;
    record.decidedAt = new Date().toISOString();
    await activationsDB.set(threadId, record);

    // نخزّن أيضًا سجلاً مفهرسًا باسم المستخدم في ماين كرافت لتسريع الفحص عند دخوله للسيرفر
    if (record.minecraftUsername) {
      await activationsDB.set(`mc:${record.minecraftUsername.toLowerCase()}`, {
        status: record.status,
        discordUserId: record.discordUserId,
        decidedAt: record.decidedAt,
      });
    }

    await interaction.reply({
      content: approve
        ? `✅ تم قبول طلب التفعيل الخاص بـ <@${record.discordUserId}> (${record.minecraftUsername}).`
        : `❌ تم رفض طلب التفعيل الخاص بـ <@${record.discordUserId}> (${record.minecraftUsername}).`,
    });

    if (approve && config.activation?.activatedRoleId) {
      try {
        const member = await interaction.guild.members.fetch(record.discordUserId);
        await member.roles.add(config.activation.activatedRoleId);
      } catch (err) {
        logger.warn('discord', `تعذر إضافة رول التفعيل للمستخدم ${record.discordUserId}: ${err.message}`);
      }
    }
    return;
  }

  // ---------- مسح المحادثة ----------
  if (customId === 'activation_clear') {
    if (!isAdmin(interaction)) {
      await interaction.reply({ content: '⛔ لا تملك صلاحية مسح المحادثة.', ephemeral: true });
      return;
    }

    await interaction.deferReply({ ephemeral: true });
    try {
      const channel = interaction.channel;
      const messages = await channel.messages.fetch({ limit: 100 });
      await channel.bulkDelete(messages, true);
      await interaction.editReply('🧹 تم مسح المحادثة (تُحذف فقط الرسائل الأحدث من 14 يومًا، وهذا قيد من Discord نفسه).');
    } catch (err) {
      await interaction.editReply(`❌ تعذر مسح المحادثة: ${err.message}`);
    }
  }
}

/* ==================== إرسال Modal طلب التفعيل ==================== */

async function handleActivationModalSubmit(interaction) {
  if (interaction.customId !== 'modal_activation_request') return;

  const mcUsername = interaction.fields.getTextInputValue('mc_username').trim();
  const note = interaction.fields.getTextInputValue('note')?.trim() || null;

  await interaction.deferReply({ ephemeral: true });

  const parentChannelId = config.activation?.requestChannelId;
  if (!parentChannelId) {
    await interaction.editReply('⚠️ لم يتم تحديد قناة طلبات التفعيل في الإعدادات (ACTIVATION_REQUEST_CHANNEL_ID).');
    return;
  }

  try {
    const parentChannel = await interaction.client.channels.fetch(parentChannelId);

    const thread = await parentChannel.threads.create({
      name: `تفعيل-${interaction.user.username}`.slice(0, 90),
      type: ChannelType.PrivateThread,
      invitable: false,
      reason: `طلب تفعيل جديد من ${interaction.user.tag}`,
    });

    await thread.members.add(interaction.user.id);

    await activationsDB.set(thread.id, {
      discordUserId: interaction.user.id,
      minecraftUsername: mcUsername,
      note,
      status: 'pending',
      createdAt: new Date().toISOString(),
    });

    const embed = new EmbedBuilder()
      .setTitle('📝 طلب تفعيل جديد')
      .setColor(0xf1c40f)
      .addFields(
        { name: 'المستخدم', value: `<@${interaction.user.id}>`, inline: true },
        { name: 'اسم ماين كرافت', value: mcUsername, inline: true },
        { name: 'ملاحظة', value: note || '—', inline: false }
      )
      .setFooter({ text: 'استخدم الأزرار أدناه للرد على الطلب' })
      .setTimestamp();

    await thread.send({ embeds: [embed], components: [buildThreadControlRow()] });
    await interaction.editReply(`✅ تم إنشاء طلب التفعيل الخاص بك: <#${thread.id}>`);
  } catch (err) {
    logger.error('error', `فشل إنشاء ثريد التفعيل: ${err.message}`);
    await interaction.editReply(`❌ حدث خطأ أثناء إنشاء طلب التفعيل: ${err.message}`);
  }
}

module.exports = {
  buildActivationRequestModal,
  buildThreadControlRow,
  handleActivationButton,
  handleActivationModalSubmit,
};
