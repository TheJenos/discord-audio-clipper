import { Events } from 'discord.js';
import type { Client, Guild } from 'discord.js';

/** Runs something for every server the bot is in or joins, and what it returns once the bot is removed. */
export function forEachGuild(client: Client<true>, start: (guild: Guild) => () => void): void {
  const running = new Map<string, () => void>();
  const add = (guild: Guild) => {
    if (!running.has(guild.id)) running.set(guild.id, start(guild));
  };
  client.guilds.cache.forEach(add);
  client.on(Events.GuildCreate, add);
  client.on(Events.GuildDelete, (guild) => {
    running.get(guild.id)?.();
    running.delete(guild.id);
  });
}
