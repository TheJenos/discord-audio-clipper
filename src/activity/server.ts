import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { Client } from 'discord.js';
import { config } from '../config';
import * as soundboardStore from '../store/soundboardStore';
import {
  MAX_NAME_LENGTH,
  SoundboardError,
  assertCanSave,
  deleteClip,
  getNowPlaying,
  maxFileSizeLabel,
  playClip,
  saveClip,
  stopPlayback,
} from '../soundboard/soundboard';
import { identify } from './auth';
import type { Identity } from './auth';

// Serves the soundboard Activity: a static page plus the small JSON API it
// talks to. Runs inside the bot process because playing a clip needs the
// bot's live voice connection.

const SESSION_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_JSON_BYTES = 16 * 1024;
const DRAIN_TIMEOUT_MS = 10_000;

const STATIC_FILES: Record<string, { file: string; type: string }> = {
  '/': { file: path.join('activity', 'index.html'), type: 'text/html; charset=utf-8' },
  '/style.css': { file: path.join('activity', 'style.css'), type: 'text/css; charset=utf-8' },
  '/app.js': { file: path.join('dist', 'activity-ui', 'app.js'), type: 'text/javascript; charset=utf-8' },
};

type Identify = (client: Client<true>, code: string, instanceId: string) => Promise<Identity>;

interface Session extends Identity {
  expiresAt: number;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readBody(req: http.IncomingMessage, maxBytes: number, tooLarge: string): Promise<Buffer> {
  if (Number(req.headers['content-length']) > maxBytes) throw new SoundboardError(tooLarge, 413);
  const chunks: Buffer[] = [];
  let size = 0;
  // Keep the connection open on failure so the error can still be sent.
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) throw new SoundboardError(tooLarge, 413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * Discards what's left of a rejected upload. Replying and hanging up while the
 * client is still sending would show it a network error, not our message.
 */
async function drain(req: http.IncomingMessage): Promise<void> {
  if (req.complete || req.destroyed) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, DRAIN_TIMEOUT_MS);
    req.once('close', () => { clearTimeout(timer); resolve(); });
    req.once('end', () => { clearTimeout(timer); resolve(); });
    req.resume();
  });
}

/** `identifyUser` is only swapped out to run the server without Discord. */
export function createActivityServer(client: Client<true>, identifyUser: Identify = identify): http.Server {
  const sessions = new Map<string, Session>();

  function requireSession(req: http.IncomingMessage): Session {
    const token = req.headers.authorization?.replace(/^Bearer /, '') ?? '';
    const session = sessions.get(token);
    if (!session || session.expiresAt < Date.now()) {
      sessions.delete(token);
      throw new SoundboardError('Your session has expired.', 401);
    }
    return session;
  }

  function requireClip(guildId: string, name: string): soundboardStore.SoundboardClip {
    const clip = soundboardStore.getClip(guildId, name);
    if (!clip) throw new SoundboardError('That clip no longer exists.', 404);
    return clip;
  }

  function describeClip(clip: soundboardStore.SoundboardClip) {
    return { name: clip.name, displayName: clip.displayName, seconds: clip.seconds ?? null };
  }

  function requireVoiceChannel({ guildId, userId }: Session) {
    const channel = client.guilds.cache.get(guildId)?.voiceStates.cache.get(userId)?.channel;
    if (!channel) throw new SoundboardError('Join a voice channel first.', 409);
    return channel;
  }

  async function signIn(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await readBody(req, MAX_JSON_BYTES, 'Request too large.');
    let parsed: { code?: unknown; instanceId?: unknown } | null;
    try {
      parsed = JSON.parse(body.toString('utf8'));
    } catch {
      parsed = null;
    }
    const { code, instanceId } = parsed ?? {};
    if (typeof code !== 'string' || typeof instanceId !== 'string') throw new SoundboardError('Invalid sign-in request.');

    const identity = await identifyUser(client, code, instanceId);

    const now = Date.now();
    for (const [token, session] of sessions) {
      if (session.expiresAt < now) sessions.delete(token);
    }
    const token = crypto.randomBytes(32).toString('base64url');
    sessions.set(token, { ...identity, expiresAt: now + SESSION_TTL_MS });
    sendJson(res, 200, { token });
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const route = `${req.method} ${url.pathname}`;

    const asset = req.method === 'GET' ? STATIC_FILES[url.pathname] : undefined;
    if (asset) {
      const content = await fs.promises.readFile(path.join(process.cwd(), asset.file));
      res.writeHead(200, { 'Content-Type': asset.type, 'Cache-Control': 'no-cache' });
      res.end(content);
      return;
    }

    if (route === 'GET /api/config') {
      sendJson(res, 200, {
        clientId: config.clientId,
        maxNameLength: MAX_NAME_LENGTH,
        maxFileSizeBytes: config.soundboardMaxFileSizeBytes,
        maxFileSizeLabel: maxFileSizeLabel(),
        maxSeconds: config.soundboardMaxSeconds,
      });
      return;
    }
    if (route === 'POST /api/session') return signIn(req, res);
    if (!url.pathname.startsWith('/api/')) throw new SoundboardError('Not found.', 404);

    const session = requireSession(req);
    const { guildId, userId } = session;
    const name = url.searchParams.get('name') ?? '';

    switch (route) {
      case 'GET /api/clips':
        sendJson(res, 200, {
          clips: soundboardStore.getClips(guildId).map(describeClip),
          playing: getNowPlaying(guildId)?.name ?? null,
        });
        return;

      case 'POST /api/clips': {
        const size = req.headers['content-length'] ? Number(req.headers['content-length']) : undefined;
        assertCanSave(guildId, name, size);
        const data = await readBody(
          req,
          config.soundboardMaxFileSizeBytes,
          `That file is too large. Max size is ${maxFileSizeLabel()}.`
        );
        // Unlike /soundboard add, never silently replace someone's clip.
        const clip = await saveClip(guildId, name, data, userId, { overwrite: false });
        sendJson(res, 201, describeClip(clip));
        return;
      }

      case 'DELETE /api/clips':
        if (!deleteClip(guildId, name)) throw new SoundboardError('That clip no longer exists.', 404);
        sendJson(res, 200, {});
        return;

      case 'GET /api/audio': {
        const clip = requireClip(guildId, name);
        const content = await fs.promises.readFile(soundboardStore.clipFilePath(guildId, clip));
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'private, no-store' });
        res.end(content);
        return;
      }

      case 'POST /api/play': {
        const clip = requireClip(guildId, name);
        const { finished } = await playClip(requireVoiceChannel(session), clip, userId);
        finished.catch((err) => console.error(`Failed to play soundboard clip ${clip.name} in guild ${guildId}:`, err));
        sendJson(res, 200, {});
        return;
      }

      case 'POST /api/stop':
        stopPlayback(requireVoiceChannel(session));
        sendJson(res, 200, {});
        return;

      default:
        throw new SoundboardError('Not found.', 404);
    }
  }

  return http.createServer((req, res) => {
    handle(req, res).catch(async (err) => {
      const expected = err instanceof SoundboardError;
      if (!expected) console.error(`Activity request ${req.method} failed:`, err);
      if (res.headersSent) {
        res.destroy();
        return;
      }
      await drain(req);
      if (!req.complete) res.setHeader('Connection', 'close');
      sendJson(res, expected ? err.status : 500, {
        error: expected ? err.message : 'Something went wrong. Please try again.',
      });
    });
  });
}

/** Starts the Activity's web server, if it has been configured. */
export function startActivityServer(client: Client<true>): void {
  if (!config.clientSecret) {
    console.log('Soundboard Activity is off (set CLIENT_SECRET to enable it).');
    return;
  }
  const server = createActivityServer(client);
  server.on('error', (err) => console.error('Soundboard Activity server error:', err));
  server.listen(config.activityPort, config.activityHost, () => {
    console.log(`Soundboard Activity listening on http://${config.activityHost}:${config.activityPort}`);
  });
}
