import { SlashCommandBuilder } from 'discord.js';
import { makeButtonBoard } from '../soundboard/buttonBoard';
import { getSoundboardDatabase } from '../soundboard/firebase';
import type { Command } from '../types';

const command: Command = {
  data: new SlashCommandBuilder()
    .setName('soundboard-buttons')
    .setDescription('Show the soundboard as a message only you can see, with a button for each sound.'),

  async execute(interaction) {
    const database = getSoundboardDatabase();
    if (!database || !interaction.guildId) {
      await interaction.reply({ content: "The soundboard isn't set up on this bot.", ephemeral: true });
      return;
    }
    const board = await makeButtonBoard(database, interaction.guildId, interaction.user.id);
    await interaction.reply({ ...board, ephemeral: true });
  },
};

export default command;
