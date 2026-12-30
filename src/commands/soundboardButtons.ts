import { SlashCommandBuilder } from 'discord.js';
import { makeButtonBoard } from '../soundboard/buttonBoard';
import { getSoundboardDatabase } from '../soundboard/firebase';
import type { Command } from '../types';

const command: Command = {
  data: new SlashCommandBuilder()
    .setName('soundboard-buttons')
    .setDescription('Post the soundboard here as a message, with a button for each sound.'),

  async execute(interaction) {
    const database = getSoundboardDatabase();
    if (!database || !interaction.guildId) {
      await interaction.reply({ content: "The soundboard isn't set up on this bot.", ephemeral: true });
      return;
    }
    const board = await makeButtonBoard(database, interaction.guildId);
    await interaction.reply(
      board ?? { content: 'The soundboard has no sounds yet. Add some with `/soundboard`.', ephemeral: true }
    );
  },
};

export default command;
