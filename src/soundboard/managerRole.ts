import type { Guild, GuildMember, Role } from 'discord.js';
import * as settingsStore from '../store/settingsStore';
import { findMember } from './people';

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
  const role = existing ?? (await createManagerRole(guild));
  settingsStore.setSoundboardRole(guild.id, role.id);
  return { role, created: !existing };
}

function createManagerRole(guild: Guild): Promise<Role> {
  return guild.roles.create({
    name: MANAGER_ROLE_NAME,
    permissions: [],
    reason: 'Lets people add, change and remove soundboard sounds',
  });
}

/**
 * Gives someone the manager role, creating it if needed. Null if they aren't in
 * the server. Doesn't save the role's ID: this runs outside the bot, which
 * keeps the settings in memory, and finds a new role by its name.
 */
export async function giveManagerRole(
  guild: Guild,
  userId: string
): Promise<{ member: GuildMember; role: Role; alreadyHad: boolean } | null> {
  const member = await findMember(guild, userId, true);
  if (!member) return null;
  const role = findManagerRole(guild) ?? (await createManagerRole(guild));
  const alreadyHad = member.roles.cache.has(role.id);
  if (!alreadyHad) await member.roles.add(role, 'Given with npm run give-role');
  return { member, role, alreadyHad };
}
