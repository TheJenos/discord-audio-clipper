import { ActionRowBuilder, ButtonBuilder, ButtonStyle, SlashCommandBuilder, TextChannel } from 'discord.js';
import * as soundboardStore from '../store/soundboardStore';
import { MAX_NAME_LENGTH, SoundboardError, assertCanSave, deleteClip, saveClip } from '../soundboard/soundboard';
import { config } from '../config';
import type { Command } from '../types';

const BUTTONS_PER_ROW = 5;
const ROWS_PER_MESSAGE = 5;
const CLIPS_PER_MESSAGE = BUTTONS_PER_ROW * ROWS_PER_MESSAGE;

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
    )
    .addSubcommand((sub) => sub.setName('open').setDescription('Open the soundboard Activity to upload and play clips')),

  async execute(interaction) {
    if (!interaction.guild) return;
    const guildId = interaction.guild.id;
    const sub = interaction.options.getSubcommand();

    if (sub === 'open') {
      if (!config.clientSecret) {
        await interaction.reply({ content: "The soundboard Activity isn't set up on this bot.", ephemeral: true });
        return;
      }
      await interaction.launchActivity();
      return;
    }

    if (sub === 'add') {
      const rawName = interaction.options.getString('name', true).trim();
      const attachment = interaction.options.getAttachment('sound', true);

      try {
        assertCanSave(guildId, rawName, attachment.size);
      } catch (err) {
        if (!(err instanceof SoundboardError)) throw err;
        await interaction.reply({ content: err.message, ephemeral: true });
        return;
      }

      await interaction.deferReply({ ephemeral: true });

      let data: Buffer;
      try {
        const response = await fetch(attachment.url);
        if (!response.ok) throw new Error(`Download failed with status ${response.status}`);
        data = Buffer.from(await response.arrayBuffer());
      } catch (err) {
        console.error(`Failed to download soundboard attachment for ${guildId}/${rawName}:`, err);
        await interaction.editReply('Could not download that file. Please try again.');
        return;
      }

      try {
        await saveClip(guildId, rawName, data, interaction.user.id);
      } catch (err) {
        if (!(err instanceof SoundboardError)) throw err;
        await interaction.editReply(err.message);
        return;
      }

      await interaction.editReply(
        `Added **${rawName}** to the soundboard. Run \`/soundboard post\` to (re)publish the buttons.`
      );
      return;
    }

    if (sub === 'remove') {
      const name = interaction.options.getString('name', true).trim();
      const removed = deleteClip(guildId, name);

      if (!removed) {
        await interaction.reply({ content: `No soundboard clip named **${name}**.`, ephemeral: true });
        return;
      }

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
