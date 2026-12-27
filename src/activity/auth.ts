import type { Client } from 'discord.js';
import { config } from '../config';
import { SoundboardError } from '../soundboard/soundboard';

const DISCORD_API = 'https://discord.com/api/v10';

export interface Identity {
  userId: string;
  guildId: string;
}

interface ActivityInstance {
  location: { kind: string; guild_id?: string | null };
  users: string[];
}

async function fetchUserId(code: string): Promise<string> {
  const tokenResponse = await fetch(`${DISCORD_API}/oauth2/token`, {
    method: 'POST',
    body: new URLSearchParams({
      client_id: config.clientId,
      client_secret: config.clientSecret ?? '',
      grant_type: 'authorization_code',
      code,
    }),
  });
  if (!tokenResponse.ok) {
    console.error(`Activity sign-in: token exchange failed (${tokenResponse.status}):`, await tokenResponse.text());
    throw new SoundboardError('Discord sign-in failed. Close the Activity and open it again.', 401);
  }
  const { access_token: accessToken } = (await tokenResponse.json()) as { access_token: string };

  const userResponse = await fetch(`${DISCORD_API}/users/@me`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!userResponse.ok) throw new SoundboardError('Discord sign-in failed. Close the Activity and open it again.', 401);
  return ((await userResponse.json()) as { id: string }).id;
}

/**
 * Works out who is using the Activity and in which server. Neither is taken
 * from the page's word: the user comes from their OAuth code, and the server
 * from Discord's own record of the Activity instance they are connected to.
 */
export async function identify(client: Client<true>, code: string, instanceId: string): Promise<Identity> {
  const userId = await fetchUserId(code);

  // Discord can take a moment to list someone who has only just joined.
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 750));

    let instance: ActivityInstance;
    try {
      instance = (await client.rest.get(
        `/applications/${config.clientId}/activity-instances/${encodeURIComponent(instanceId)}`
      )) as ActivityInstance;
    } catch (err) {
      if ((err as { status?: number }).status === 404) continue;
      throw err;
    }
    if (!instance.users.includes(userId)) continue;

    const guildId = instance.location.guild_id;
    if (!guildId) throw new SoundboardError('Open the soundboard from a voice channel in a server.', 403);
    if (!client.guilds.cache.has(guildId)) {
      throw new SoundboardError("I'm not a member of this server. Ask an admin to invite me with the bot scope.", 403);
    }
    return { userId, guildId };
  }
  throw new SoundboardError("Couldn't confirm you're in this Activity. Close it and open it again.", 403);
}
