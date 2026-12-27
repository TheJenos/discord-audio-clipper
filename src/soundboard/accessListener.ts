import type { Client, Guild, GuildMember } from 'discord.js';
import type { DataSnapshot, Database } from 'firebase-admin/database';
import { ServerValue } from 'firebase-admin/database';
import { config } from '../config';
import { forEachGuild } from './forEachGuild';
import { MANAGER_ROLE_NAME, findManagerRole } from './managerRole';
import { describeMember, findMember, getLinkedUser } from './people';

// Answers "who am I, and may I change sounds here?" for the Activity. Its Firebase sign-in is
// anonymous, so the first time it also sends a code from Discord's sign-in,
// which the bot trades for who the person is. The answer goes to
// access/<guildId>/<uid>, where the database rules look for it; it runs out
// after 5 minutes, so the Activity keeps asking and a removed role takes effect.

/** Why someone can't change sounds. The Activity turns these into messages. */
type Refusal = 'sign-in' | 'role' | 'no-role' | 'not-set-up' | 'error';

const REQUEST_TIMEOUT_MS = 10_000;

export function startAccessListener(client: Client<true>, database: Database): void {
  forEachGuild(client, (guild) => {
    // Old answers have run out, or are about to. Whoever is still there asks again.
    database.ref(`access/${guild.id}`).remove().catch((err) => {
      console.error(`Could not clear old soundboard access in guild ${guild.id}:`, err);
    });

    const ref = database.ref(`checks/${guild.id}`);
    const onCheck = (check: DataSnapshot) => {
      void answer(database, guild, check).catch((err) => {
        console.error(`Could not answer a soundboard access check in guild ${guild.id}:`, err);
      });
    };
    ref.on('child_added', onCheck, (err) => {
      console.error(`Lost the soundboard access checks for guild ${guild.id}:`, err);
    });
    return () => ref.off('child_added', onCheck);
  });
}

async function answer(database: Database, guild: Guild, check: DataSnapshot): Promise<void> {
  const uid = check.key;
  if (!uid) return;
  const code: unknown = check.child('code').val();
  const removed = check.ref.remove();

  let refusal: Refusal | null;
  let member: GuildMember | null = null;
  try {
    const userId = await findUser(database, uid, code);
    if (userId) member = await findMember(guild, userId, true);
    refusal = userId ? findRefusal(guild, member) : 'sign-in';
  } catch (err) {
    console.error(`Soundboard access check failed in guild ${guild.id}:`, err);
    refusal = err instanceof NotSetUpError ? 'not-set-up' : 'error';
  }

  await removed;
  await database.ref(`access/${guild.id}/${uid}`).set({
    canEdit: refusal === null,
    reason: refusal,
    // The rules only accept this name in the list of changes.
    name: member && describeMember(member),
    role: findManagerRole(guild)?.name ?? MANAGER_ROLE_NAME,
    at: ServerValue.TIMESTAMP,
  });
}

class NotSetUpError extends Error {}

async function findUser(database: Database, uid: string, code: unknown): Promise<string | null> {
  if (typeof code !== 'string') return getLinkedUser(database, uid);
  if (!config.clientSecret) {
    throw new NotSetUpError('CLIENT_SECRET is not set, so nobody can sign in. See docs/GUIDE.md §13.');
  }
  const userId = await identify(code, config.clientSecret);
  await database.ref(`links/${uid}`).set(userId);
  return userId;
}

function findRefusal(guild: Guild, member: GuildMember | null): Refusal | null {
  const role = findManagerRole(guild);
  if (!role) return 'no-role';
  return member?.roles.cache.has(role.id) ? null : 'role';
}

/** Trades a sign-in code for the ID of the Discord user it belongs to. */
async function identify(code: string, clientSecret: string): Promise<string> {
  const token = await requestJson('https://discord.com/api/v10/oauth2/token', {
    method: 'POST',
    body: new URLSearchParams({
      client_id: config.clientId,
      client_secret: clientSecret,
      grant_type: 'authorization_code',
      code,
    }),
  });
  const user = await requestJson('https://discord.com/api/v10/users/@me', {
    headers: { Authorization: `Bearer ${token.access_token}` },
  });
  if (typeof user.id !== 'string') throw new Error('Discord did not say who signed in.');
  return user.id;
}

async function requestJson(url: string, init: RequestInit): Promise<Record<string, unknown>> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(`${new URL(url).pathname} answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
  }
  return (await response.json()) as Record<string, unknown>;
}
