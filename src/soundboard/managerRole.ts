import type { Guild, Role } from 'discord.js';
import * as settingsStore from '../store/settingsStore';

// The role that lets someone add, change and remove soundboard sounds. It
// carries no Discord permissions of its own.

export const MANAGER_ROLE_NAME = 'Soundboard Manager';

/** The server's manager role: the one created before, even if renamed since, or else one with its name. */
export function findManagerRole(guild: Guild): Role | undefined {
  const { soundboardRoleId } = settingsStore.getGuildSettings(guild.id);
  return (
    (soundboardRoleId ? guild.roles.cache.get(soundboardRoleId) : undefined) ??
    guild.roles.cache.find((role) => role.name === MANAGER_ROLE_NAME)
  );
}

const creating = new Map<string, Promise<{ role: Role; created: boolean }>>();

/** Creates the manager role unless the server already has it. */
export function ensureManagerRole(guild: Guild): Promise<{ role: Role; created: boolean }> {
  let pending = creating.get(guild.id);
  if (!pending) {
    pending = findOrCreate(guild).finally(() => creating.delete(guild.id));
    creating.set(guild.id, pending);
  }
  return pending;
}

async function findOrCreate(guild: Guild): Promise<{ role: Role; created: boolean }> {
  const existing = findManagerRole(guild);
  const role =
    existing ??
    (await guild.roles.create({
      name: MANAGER_ROLE_NAME,
      permissions: [],
      reason: 'Lets people add, change and remove soundboard sounds',
    }));
  settingsStore.setSoundboardRole(guild.id, role.id);
  return { role, created: !existing };
}
