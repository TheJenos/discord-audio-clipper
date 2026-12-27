import { Client } from 'discord.js';
import { config } from './config';
import { giveManagerRole } from './soundboard/managerRole';
import { describeMember, isSnowflake } from './soundboard/people';

// npm run give-role <user ID> [server ID]
// Only makes requests, without logging in, so it can run next to the bot.

const USAGE = 'Usage: npm run give-role <user ID> [server ID]';

async function main(client: Client): Promise<void> {
  const [userId, serverId] = process.argv.slice(2);
  if (!isSnowflake(userId) || (serverId !== undefined && !isSnowflake(serverId))) {
    throw new Error(
      `${USAGE}\nTo copy an ID, turn on Developer Mode in Discord (Settings > Advanced), then right-click the person or server.`
    );
  }

  const guild = await client.guilds.fetch(serverId ?? (await findOnlyServer(client)));
  const given = await giveManagerRole(guild, userId);
  if (!given) throw new Error(`User ${userId} isn't in ${guild.name}.`);

  const name = describeMember(given.member);
  console.log(
    given.alreadyHad
      ? `${name} already has the ${given.role.name} role in ${guild.name}.`
      : `Gave ${name} the ${given.role.name} role in ${guild.name}.`
  );
}

async function findOnlyServer(client: Client): Promise<string> {
  const servers = [...(await client.guilds.fetch()).values()];
  if (servers.length === 1) return servers[0].id;
  if (servers.length === 0) throw new Error("The bot isn't in any server.");
  const list = servers.map((server) => `  ${server.id}  ${server.name}`).join('\n');
  throw new Error(`The bot is in several servers. Add the ID of the one you mean:\n${list}\n${USAGE}`);
}

function explain(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === 50013) {
    return "The bot isn't allowed to do that. Give it Manage Roles, and put its own role above the soundboard's in Server Settings > Roles.";
  }
  if (code === 10004 || code === 50001) return "The bot isn't in that server.";
  return err instanceof Error ? err.message : String(err);
}

const client = new Client({ intents: [] });
client.rest.setToken(config.token);
main(client)
  .catch((err) => {
    console.error(explain(err));
    process.exitCode = 1;
  })
  .finally(() => client.destroy());
