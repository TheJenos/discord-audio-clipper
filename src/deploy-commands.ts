import { ApplicationCommandType, REST, Routes } from 'discord.js';
import type { APIApplicationCommand } from 'discord.js';
import { config } from './config';
import joinCommand from './commands/join';
import leaveCommand from './commands/leave';
import clipCommand from './commands/clip';
import autojoinCommand from './commands/autojoin';
import voiceclipCommand from './commands/voiceclip';
import soundboardCommand from './commands/soundboard';
import soundboardButtonsCommand from './commands/soundboardButtons';
import soundboardRoleCommand from './commands/soundboardRole';

const commands = [
  joinCommand,
  leaveCommand,
  clipCommand,
  autojoinCommand,
  voiceclipCommand,
  soundboardCommand,
  soundboardButtonsCommand,
  soundboardRoleCommand,
].map((command) => command.data.toJSON());

const rest = new REST().setToken(config.token);

(async () => {
  try {
    const route = config.guildId
      ? Routes.applicationGuildCommands(config.clientId, config.guildId)
      : Routes.applicationCommands(config.clientId);

    // Enabling Activities gives the app a global "Launch" Entry Point command.
    // Discord rejects a global bulk update that leaves it out, so carry it over.
    const entryPoints = config.guildId
      ? []
      : ((await rest.get(route)) as APIApplicationCommand[]).filter(
          (command) => command.type === ApplicationCommandType.PrimaryEntryPoint
        );

    await rest.put(route, { body: [...commands, ...entryPoints] });

    console.log(
      `Registered ${commands.length} slash command(s)${config.guildId ? ` to guild ${config.guildId}` : ' globally'}.`
    );
  } catch (err) {
    console.error('Failed to register slash commands:', err);
    process.exitCode = 1;
  }
})();
