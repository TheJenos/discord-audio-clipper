import { SlashCommandBuilder } from 'discord.js';
import { getSoundboardDatabase } from '../soundboard/firebase';
import type { Command } from '../types';

const command: Command = {
  data: new SlashCommandBuilder()
    .setName('soundboard')
    .setDescription('Open the soundboard to upload sounds and play them in your voice channel.'),

  async execute(interaction) {
    if (!getSoundboardDatabase()) {
      await interaction.reply({ content: "The soundboard isn't set up on this bot.", ephemeral: true });
      return;
    }
    await interaction.launchActivity();
  },
};

export default command;
