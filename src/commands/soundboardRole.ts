import { MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { MANAGER_ROLE_NAME, ensureManagerRole, findManagerRole } from '../soundboard/managerRole';
import type { Command } from '../types';

const command: Command = {
  data: new SlashCommandBuilder()
    .setName('soundboard-role')
    .setDescription('Create the role that lets people add, change and remove soundboard sounds.')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles),

  async execute(interaction) {
    const guild = interaction.guild;
    if (!guild) return;

    if (!findManagerRole(guild) && !guild.members.me?.permissions.has(PermissionFlagsBits.ManageRoles)) {
      await interaction.reply({
        content:
          'I need the **Manage Roles** permission to create the role. Give it to me and run this again, or ' +
          `create a role called exactly **${MANAGER_ROLE_NAME}** yourself.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const { role, created } = await ensureManagerRole(guild);
    await interaction.editReply(
      `${created ? `Created ${role}.` : `This server already has ${role}.`} ` +
        'Give it to anyone who should be able to add, change or remove sounds. Everyone can still play them.'
    );
  },
};

export default command;
