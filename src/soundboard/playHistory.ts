import { PermissionFlagsBits } from 'discord.js';
import type { Client, Guild, VoiceBasedChannel } from 'discord.js';
import type { Database } from 'firebase-admin/database';
import { ServerValue } from 'firebase-admin/database';
import { forEachGuild } from './forEachGuild';
import { describeMember, findMember, getLinkedUser } from './people';

// Who played what and where, at history/<guildId>, for the Activity to show. The
// Activity itself writes who changed what, at changes/<guildId>. Both are only
// kept for a while.

const DAY_MS = 24 * 60 * 60 * 1000;
const KEEP_MS = { history: 7 * DAY_MS, changes: 60 * DAY_MS };
const TRIM_INTERVAL_MS = 60 * 60 * 1000;

export function startTrimmingHistory(client: Client<true>, database: Database): void {
  forEachGuild(client, (guild) => {
    const trim = () => {
      for (const [list, keepMs] of Object.entries(KEEP_MS)) {
        deleteOld(database, `${list}/${guild.id}`, keepMs).catch((err) => {
          console.error(`Could not trim the soundboard's ${list} for guild ${guild.id}:`, err);
        });
      }
    };
    trim();
    const timer = setInterval(trim, TRIM_INTERVAL_MS);
    timer.unref();
    return () => clearInterval(timer);
  });
}

async function deleteOld(database: Database, path: string, keepMs: number): Promise<void> {
  const entries = database.ref(path);
  const old = await entries.orderByChild('at').endAt(Date.now() - keepMs).get();
  if (!old.exists()) return;
  await entries.update(Object.fromEntries(Object.keys(old.val()).map((id) => [id, null])));
}

/** Everyone in the server can read the history, so channels some can't see aren't named. */
function isPublic(guild: Guild, channel: VoiceBasedChannel): boolean {
  return channel.permissionsFor(guild.roles.everyone).has(PermissionFlagsBits.ViewChannel);
}

async function getClipName(database: Database, guildId: string, clipId: string): Promise<string | null> {
  return (await database.ref(`clips/${guildId}/${clipId}/name`).get()).val();
}

export async function recordPlay(
  database: Database,
  channel: VoiceBasedChannel,
  played: { clipId: string } | { instant: string; name: string },
  uid: unknown
): Promise<void> {
  const { guild } = channel;
  const [name, userId] = await Promise.all([
    'name' in played ? played.name : getClipName(database, guild.id, played.clipId),
    typeof uid === 'string' ? getLinkedUser(database, uid) : null,
  ]);
  // Deleted while it was loading.
  if (!name) return;
  const member = userId ? await findMember(guild, userId, false) : null;
  await database.ref(`history/${guild.id}`).push({
    ...played,
    name,
    by: member && describeMember(member),
    channel: isPublic(guild, channel) ? channel.name : null,
    at: ServerValue.TIMESTAMP,
  });
}
