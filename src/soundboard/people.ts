import type { Guild, GuildMember } from 'discord.js';
import type { Database } from 'firebase-admin/database';

// Who is behind an anonymous Firebase sign-in. accessListener.ts links them.

export const isSnowflake = (id: unknown): id is string => typeof id === 'string' && /^[0-9]{5,25}$/.test(id);

export async function getLinkedUser(database: Database, uid: string): Promise<string | null> {
  const userId: unknown = (await database.ref(`links/${uid}`).get()).val();
  return isSnowflake(userId) ? userId : null;
}

/** Null if they aren't in the server. `fresh` asks Discord again: without the members intent, the cache goes stale. */
export async function findMember(guild: Guild, userId: string, fresh: boolean): Promise<GuildMember | null> {
  return guild.members.fetch({ user: userId, force: fresh }).catch((err) => {
    if (err?.code === 10007 || err?.code === 10013) return null; // unknown member or user
    throw err;
  });
}

/** Their name in the server. Anyone can copy a nickname, so it comes with the username, which is unique. */
export function describeMember({ displayName, user }: GuildMember): string {
  return displayName === user.username ? displayName : `${displayName} (@${user.username})`;
}
