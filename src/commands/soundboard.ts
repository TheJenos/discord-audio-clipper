import fs from 'node:fs';
import path from 'node:path';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, SlashCommandBuilder, TextChannel } from 'discord.js';
import * as soundboardStore from '../store/soundboardStore';
import { config } from '../config';
import type { Command } from '../types';

const MAX_NAME_LENGTH = 60;
const BUTTONS_PER_ROW = 5;
const ROWS_PER_MESSAGE = 5;
const CLIPS_PER_MESSAGE = BUTTONS_PER_ROW * ROWS_PER_MESSAGE;

const EXTENSION_BY_MIME: Record<string, string> = {
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/ogg': '.ogg',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/wave': '.wav',
  'audio/webm': '.webm',
  'audio/flac': '.flac',
  'audio/x-flac': '.flac',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a',
};
const ALLOWED_EXTENSIONS = new Set(['.mp3', '.ogg', '.wav', '.webm', '.flac', '.m4a', '.opus']);

export function buttonCustomId(name: string): string {
  return `sb:${name}`;
}

export function buildSoundboardRows(clips: soundboardStore.SoundboardClip[]): ActionRowBuilder<ButtonBuilder>[] {
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];
  for (let i = 0; i < clips.length; i += BUTTONS_PER_ROW) {
    const row = new ActionRowBuilder<ButtonBuilder>();
    for (const clip of clips.slice(i, i + BUTTONS_PER_ROW)) {
      row.addComponents(
        new ButtonBuilder()
          .setCustomId(buttonCustomId(clip.name))
          .setLabel(clip.displayName.slice(0, 80))
          .setEmoji('🔊')
          .setStyle(ButtonStyle.Secondary)
      );
    }
    rows.push(row);
  }
  return rows;
}

function resolveExtension(attachment: { name: string; contentType: string | null }): string | null {
  const fromName = path.extname(attachment.name).toLowerCase();
  if (ALLOWED_EXTENSIONS.has(fromName)) return fromName;

  const fromMime = attachment.contentType ? EXTENSION_BY_MIME[attachment.contentType.toLowerCase()] : undefined;
  return fromMime ?? null;
}

const command: Command = {
  data: new SlashCommandBuilder()
    .setName('soundboard')
    .setDescription('Manage the soundboard: sound-effect buttons anyone can click to play a clip in voice.')
    .addSubcommand((sub) =>
      sub
        .setName('add')
        .setDescription('Add (or replace) a soundboard clip')
        .addStringOption((option) =>
          option
            .setName('name')
            .setDescription('Name shown on the button')
            .setMaxLength(MAX_NAME_LENGTH)
            .setRequired(true)
        )
        .addAttachmentOption((option) =>
          option.setName('sound').setDescription('The audio file to play (mp3, ogg, wav, ...)').setRequired(true)
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('remove')
        .setDescription('Remove a soundboard clip')
        .addStringOption((option) =>
          option.setName('name').setDescription('Name of the clip to remove').setRequired(true)
        )
    )
    .addSubcommand((sub) => sub.setName('list').setDescription('List all saved soundboard clips'))
    .addSubcommand((sub) =>
      sub.setName('post').setDescription('Post (or refresh) the soundboard buttons in this channel')
    ),

  async execute(interaction) {
    if (!interaction.guild) return;
    const guildId = interaction.guild.id;
    const sub = interaction.options.getSubcommand();

    if (sub === 'add') {
      const rawName = interaction.options.getString('name', true).trim();
      const attachment = interaction.options.getAttachment('sound', true);

      if (!rawName) {
        await interaction.reply({ content: 'The name cannot be empty.', ephemeral: true });
        return;
      }

      const extension = resolveExtension(attachment);
      if (!extension) {
        await interaction.reply({
          content: 'That doesn\'t look like a supported audio file. Try mp3, ogg, wav, m4a, flac, opus, or webm.',
          ephemeral: true,
        });
        return;
      }

      if (attachment.size > config.soundboardMaxFileSizeBytes) {
        const maxMb = (config.soundboardMaxFileSizeBytes / (1024 * 1024)).toFixed(1);
        await interaction.reply({ content: `That file is too large. Max size is ${maxMb}MB.`, ephemeral: true });
        return;
      }

      const name = rawName.toLowerCase();
      const existing = soundboardStore.getClips(guildId);
      if (!existing.some((clip) => clip.name === name) && existing.length >= config.soundboardMaxClips) {
        await interaction.reply({
          content: `This server already has the max of ${config.soundboardMaxClips} soundboard clips. Remove one first.`,
          ephemeral: true,
        });
        return;
      }

      await interaction.deferReply({ ephemeral: true });

      const dir = soundboardStore.clipsDir(guildId);
      fs.mkdirSync(dir, { recursive: true });
      const fileName = `${name.replace(/[^a-z0-9_-]/g, '_')}-${Date.now()}${extension}`;
      const filePath = path.join(dir, fileName);

      try {
        const response = await fetch(attachment.url);
        if (!response.ok || !response.body) {
          throw new Error(`Download failed with status ${response.status}`);
        }
        const buffer = Buffer.from(await response.arrayBuffer());
        fs.writeFileSync(filePath, buffer);
      } catch (err) {
        console.error(`Failed to download soundboard attachment for ${guildId}/${name}:`, err);
        await interaction.editReply('Could not download that file. Please try again.');
        return;
      }

      const replacedFileName = soundboardStore.upsertClip(guildId, {
        name,
        displayName: rawName.slice(0, 80),
        fileName,
        addedBy: interaction.user.id,
        addedAt: Date.now(),
      });

      if (replacedFileName) {
        fs.rm(path.join(dir, replacedFileName), { force: true }, () => {});
      }

      await interaction.editReply(
        `Added **${rawName}** to the soundboard. Run \`/soundboard post\` to (re)publish the buttons.`
      );
      return;
    }

    if (sub === 'remove') {
      const name = interaction.options.getString('name', true).trim();
      const removed = soundboardStore.removeClip(guildId, name);

      if (!removed) {
        await interaction.reply({ content: `No soundboard clip named **${name}**.`, ephemeral: true });
        return;
      }

      fs.rm(soundboardStore.clipFilePath(guildId, removed), { force: true }, () => {});

      await interaction.reply(
        `Removed **${removed.displayName}** from the soundboard. Run \`/soundboard post\` to refresh the buttons.`
      );
      return;
    }

    if (sub === 'list') {
      const clips = soundboardStore.getClips(guildId);
      if (clips.length === 0) {
        await interaction.reply({
          content: 'No soundboard clips yet. Add one with `/soundboard add`.',
          ephemeral: true,
        });
        return;
      }

      await interaction.reply({
        content: `**Soundboard clips (${clips.length}):**\n${clips.map((clip) => `• ${clip.displayName}`).join('\n')}`,
        ephemeral: true,
      });
      return;
    }

    // post
    const channel = interaction.channel;
    if (!channel || !(channel instanceof TextChannel)) {
      await interaction.reply({ content: 'This can only be used in a server text channel.', ephemeral: true });
      return;
    }

    const clips = soundboardStore.getClips(guildId);
    if (clips.length === 0) {
      await interaction.reply({
        content: 'No soundboard clips yet. Add one with `/soundboard add` first.',
        ephemeral: true,
      });
      return;
    }

    await interaction.deferReply({ ephemeral: true });

    for (const ref of soundboardStore.getMessages(guildId)) {
      try {
        const oldChannel = await interaction.guild.channels.fetch(ref.channelId);
        if (oldChannel?.isTextBased()) {
          await oldChannel.messages.delete(ref.messageId);
        }
      } catch {
        // Message or channel already gone - nothing to clean up.
      }
    }

    const newRefs: soundboardStore.SoundboardMessageRef[] = [];
    for (let i = 0; i < clips.length; i += CLIPS_PER_MESSAGE) {
      const rows = buildSoundboardRows(clips.slice(i, i + CLIPS_PER_MESSAGE));
      const message = await channel.send({
        content: i === 0 ? '🔊 **Soundboard** — click a button to play it in your voice channel.' : undefined,
        components: rows,
      });
      newRefs.push({ channelId: channel.id, messageId: message.id });
    }

    soundboardStore.setMessages(guildId, newRefs);
    await interaction.editReply(`Posted the soundboard (${clips.length} clip(s)) in ${channel}.`);
  },
};

export default command;
