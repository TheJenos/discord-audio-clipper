// The bot's side of the soundboard: real code, real database emulator, fake
// Discord voice. Run through `npm test`.
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'soundboard-test-'));
Object.assign(process.env, {
  DISCORD_TOKEN: 'x', CLIENT_ID: '1', CLIENT_SECRET: 'shh', DATA_DIR: path.join(tmp, 'data'), TEMP: tmp, TMP: tmp, TMPDIR: tmp,
  FIREBASE_DATABASE_URL: 'http://127.0.0.1:9000?ns=soundboard-bot-test', FIREBASE_SERVICE_ACCOUNT_PATH: '',
  DOTENV_CONFIG_PATH: path.join(tmp, 'none'),
});
const { connections, settings, sleep, makeGuild, guilds } = require('./fakeDiscord');
const { getSoundboardDatabase } = require('../dist/soundboard/firebase');
const { startPlayListener } = require('../dist/soundboard/playListener');
const { sweep } = require('../dist/soundboard/clipCache');
const { skipLeadingSilence } = require('../dist/soundboard/leadingSilence');
const visits = require('../dist/voice/channelVisits');
const recorder = require('../dist/voice/recorder');
const { playClipNotification } = require('../dist/voice/notifySound');

const db = getSoundboardDatabase();
const client = { guilds: { cache: guilds }, on() {} };
let nextGuild = 100000;
let guild;
let returned;

function wav(frequency, seconds, amplitude = 6000) {
  const samples = Math.round(48000 * seconds);
  const file = Buffer.alloc(44 + samples * 2);
  file.write('RIFF', 0); file.writeUInt32LE(36 + samples * 2, 4); file.write('WAVEfmt ', 8);
  file.writeUInt32LE(16, 16); file.writeUInt16LE(1, 20); file.writeUInt16LE(1, 22);
  file.writeUInt32LE(48000, 24); file.writeUInt32LE(96000, 28); file.writeUInt16LE(2, 32); file.writeUInt16LE(16, 34);
  file.write('data', 36); file.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) file.writeInt16LE(Math.round(amplitude * Math.sin((2 * Math.PI * frequency * i) / 48000)), 44 + i * 2);
  return file;
}

/** Strength of one frequency in what a channel heard (Goertzel), as a sine amplitude. */
function strength(channel, frequency, fromFrame = 0, frames = Infinity) {
  const pcm = Buffer.concat(channel.heard.slice(fromFrame, fromFrame + frames));
  const count = pcm.length / 4;
  let re = 0, im = 0;
  for (let i = 0; i < count; i++) {
    const value = pcm.readInt16LE(i * 4), angle = (2 * Math.PI * frequency * i) / 48000;
    re += value * Math.cos(angle); im -= value * Math.sin(angle);
  }
  return (2 * Math.hypot(re, im)) / count;
}

async function until(condition, what, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!(await condition())) {
    if (Date.now() > deadline) assert.fail(`timed out: ${what}`);
    await sleep(10);
  }
}

const addedAt = new Map();
const addClip = (id, data) => {
  addedAt.set(id, Date.now());
  return db.ref().update({
    [`clips/${guild.id}/${id}`]: { name: id, seconds: 1, size: data.length, addedAt: addedAt.get(id) },
    [`audio/${guild.id}/${id}`]: data.toString('base64'),
  });
};
const press = (clipId, channel, at = Date.now()) => db.ref(`plays/${guild.id}`).push({ clipId, channelId: channel.id, at });
const cached = (id) => path.join(tmp, 'discord-soundboard', guild.id, `${id}-${addedAt.get(id)}.pcm`);
const quiet = async (run) => {
  const original = console.error; console.error = () => {};
  try { await run(); } finally { console.error = original; }
};

before(async () => {
  visits.setOnReturn((channel) => returned.push(channel.name));
  // The bot isn't bound by the rules, but its queries need their indexes.
  const response = await fetch('http://127.0.0.1:9000/.settings/rules.json?ns=soundboard-bot-test', {
    method: 'PUT',
    headers: { Authorization: 'Bearer owner' },
    body: fs.readFileSync(path.join(__dirname, '..', 'database.rules.json')),
  });
  assert.ok(response.ok, 'rules loaded');
});
beforeEach(async () => {
  guild = makeGuild(String(nextGuild++), ['A', 'B', 'C']);
  returned = [];
  settings.moves.length = 0; settings.failMovesTo.clear();
  // Each test gets its own server, so listen to just that one.
  startPlayListener({ ...client, guilds: { cache: new Map([[guild.id, guild]]) } });
  await addClip('low', wav(450, 1));
  await addClip('high', wav(1000, 1));
});
afterEach(() => {
  visits.cancelVisits(guild.id);
  recorder.stopRecording(guild.id);
  connections.get(guild.id)?.destroy();
});
after(() => { fs.rmSync(tmp, { recursive: true, force: true }); setTimeout(() => process.exit(), 50); });

test('joins when in no channel, plays, stays and records', async () => {
  const request = await press('low', guild.A);
  await until(() => guild.A.heard.length > 45, 'audio in A');
  assert.equal((await request.get()).exists(), false, 'request is cleared');
  await sleep(400);
  assert.equal(connections.get(guild.id)?.channel, guild.A);
  assert.ok(recorder.getRecording(guild.id));
  assert.ok(strength(guild.A, 450) > 4000);
});

test('joining downloads every clip, new uploads follow, deletions are removed', async () => {
  await visits.joinToStay(guild.A);
  await until(() => fs.existsSync(cached('low')) && fs.existsSync(cached('high')), 'pre-download');
  await addClip('late', wav(500, 0.2));
  await until(() => fs.existsSync(cached('late')), 'late upload');
  await db.ref().update({ [`clips/${guild.id}/late`]: null, [`audio/${guild.id}/late`]: null });
  await until(() => !fs.existsSync(cached('late')), 'removal');
  // A cached clip needs no download: it still plays with its audio gone from Firebase.
  await db.ref(`audio/${guild.id}/low`).remove();
  await press('low', guild.A);
  await until(() => guild.A.heard.length > 20, 'cached play');
});

test('clips are downloaded before the bot joins anything, and again on joining if deleted', async () => {
  await until(() => fs.existsSync(cached('low')) && fs.existsSync(cached('high')), 'download at start');
  assert.equal(connections.has(guild.id), false);
  fs.rmSync(cached('high'));
  await visits.joinToStay(guild.A);
  await until(() => fs.existsSync(cached('high')), 'downloaded again');
});

test('silence at the start of a clip is skipped', async () => {
  const tone = wav(450, 0.5);
  const silence = Buffer.alloc(48000 * 2 * 0.6);
  const late = Buffer.concat([tone.subarray(0, 44), silence, tone.subarray(44)]);
  late.writeUInt32LE(late.length - 8, 4); late.writeUInt32LE(late.length - 44, 40);
  await addClip('late', late);
  await visits.joinToStay(guild.A);
  await until(() => fs.existsSync(cached('late')), 'pre-download');
  await press('late', guild.A);
  await until(() => guild.A.heard.length > 0, 'audio');
  await sleep(900);
  assert.ok(guild.A.heard.length < 35, `${guild.A.heard.length} frames, not the full 55`);
  assert.ok(strength(guild.A, 450, 3, 15) > 4000, 'heard from the start');
});

test('only silence before the sound is skipped', () => {
  const pcm = (...values) => Buffer.from(new Int16Array(values.flatMap((value) => [value, value])).buffer);
  const zeros = (count) => Array(count).fill(0);
  const LEAD = 480; // 10ms
  assert.equal(skipLeadingSilence(pcm(...zeros(5000), 9000, 0, 0)).length, (LEAD + 3) * 4);
  assert.equal(skipLeadingSilence(pcm(...zeros(5000), 40, 0, 0)).length, (LEAD + 3) * 4, 'quiet clips too');
  assert.equal(skipLeadingSilence(pcm(...zeros(100), 9000)).length, 101 * 4, 'too short to matter');
  assert.equal(skipLeadingSilence(pcm(9000, ...zeros(5000))).length, 5001 * 4, 'the end is kept');
  assert.equal(skipLeadingSilence(pcm(...zeros(1000))).length, 1000 * 4, 'all silent');
  assert.equal(skipLeadingSilence(Buffer.alloc(0)).length, 0);
});

test('replaced audio is used, while renaming downloads nothing', async () => {
  await visits.joinToStay(guild.A);
  await until(() => fs.existsSync(cached('low')), 'pre-download');
  const old = cached('low');
  const { mtimeMs } = fs.statSync(old);
  await db.ref(`clips/${guild.id}/low`).update({ name: 'renamed', order: 3 });
  await sleep(200);
  assert.equal(fs.statSync(old).mtimeMs, mtimeMs, 'not downloaded again');

  await addClip('low', wav(700, 1));
  await until(() => fs.existsSync(cached('low')) && !fs.existsSync(old), 'swap');
  await press('low', guild.A);
  await until(() => guild.A.heard.length > 30, 'audio');
  assert.ok(strength(guild.A, 700, 8, 20) > 4000, 'new audio');
  assert.ok(strength(guild.A, 450, 8, 20) < 500, 'not the old');
});

test('different sounds and repeated presses mix together', async () => {
  await visits.joinToStay(guild.A);
  await until(() => fs.existsSync(cached('low')) && fs.existsSync(cached('high')), 'pre-download');
  await Promise.all([press('low', guild.A), press('high', guild.A), press('low', guild.A)]);
  await until(() => guild.A.heard.length > 0, 'start');
  await sleep(1500);
  // One second of sound, not three: they overlapped instead of queueing.
  assert.ok(guild.A.heard.length < 70, `${guild.A.heard.length} frames`);
  assert.ok(strength(guild.A, 1000, 10, 30) > 4000, 'high is there');
  assert.ok(strength(guild.A, 450, 10, 30) > 6000, 'low is there, more than once');
});

test('a sound pressed mid-play is heard right away, and the chime does not cut it off', async () => {
  await visits.joinToStay(guild.A);
  await until(() => fs.existsSync(cached('low')) && fs.existsSync(cached('high')), 'pre-download');
  await press('low', guild.A);
  await until(() => guild.A.heard.length > 10, 'low playing');
  playClipNotification(connections.get(guild.id));
  const pressedAt = guild.A.heard.length;
  await press('high', guild.A);
  await until(() => guild.A.heard.length >= pressedAt + 25, 'more audio');
  assert.ok(strength(guild.A, 1000, pressedAt + 10, 15) > 3500, 'high within 200ms');
  assert.ok(strength(guild.A, 450, pressedAt + 10, 15) > 3500, 'low still going');
});

test('loud overlaps are turned down, not clipped', async () => {
  await addClip('loud', wav(300, 0.6, 30000));
  await visits.joinToStay(guild.A);
  await until(() => fs.existsSync(cached('loud')), 'pre-download');
  await Promise.all(Array.from({ length: 6 }, () => press('loud', guild.A)));
  await until(() => guild.A.heard.length > 25, 'audio');
  // Clipping a sine adds odd harmonics.
  assert.ok(strength(guild.A, 300, 8, 15) > 20000);
  assert.ok(strength(guild.A, 900, 8, 15) < 1000, `third harmonic ${strength(guild.A, 900, 8, 15)}`);
});

test('visits another channel after current sounds finish, then goes home', async () => {
  await visits.joinToStay(guild.A);
  const recording = recorder.getRecording(guild.id);
  await until(() => fs.existsSync(cached('low')) && fs.existsSync(cached('high')), 'pre-download');
  await press('low', guild.A);
  await until(() => guild.A.heard.length > 5, 'A playing');
  await Promise.all([press('high', guild.B), press('low', guild.B)]);
  await until(() => guild.B.heard.length > 10, 'B playing');
  assert.ok(guild.A.heard.length >= 48, `A finished (${guild.A.heard.length})`);
  assert.equal(visits.isVisiting(guild.id), true);

  // Someone talks in B: it must not reach A's recording.
  let mixedIn = 0;
  recording.buffer.mix = () => { mixedIn++; };
  const connection = connections.get(guild.id);
  connection.lastReceiveStream = null;
  connection.receiver.speaking.emit('start', 'someone-in-b');
  assert.equal(connection.lastReceiveStream, null, 'not even subscribed');

  await until(() => returned.length > 0, 'return', 8000);
  assert.deepEqual(settings.moves, [guild.A.id, guild.B.id, guild.A.id]);
  assert.deepEqual(returned, ['A']);
  assert.ok(guild.B.heard.length < 70, 'both B sounds played together');
  assert.equal(mixedIn, 0);
  assert.equal(recorder.getRecording(guild.id), recording, 'same recording kept');
  connection.receiver.speaking.emit('start', 'someone-in-a');
  assert.ok(connection.lastReceiveStream, 'recording again at home');
});

test('goes straight from one visited channel to the next', async () => {
  await visits.joinToStay(guild.A);
  await press('low', guild.B);
  await press('high', guild.C);
  await until(() => returned.length > 0, 'return', 9000);
  assert.deepEqual(settings.moves, [guild.A.id, guild.B.id, guild.C.id, guild.A.id]);
});

test('people talking through many visits do not use up audio memory', async () => {
  await visits.joinToStay(guild.A);
  const recording = recorder.getRecording(guild.id);
  for (let i = 0; i < 60; i++) {
    connections.get(guild.id).receiver.speaking.emit('start', `person-${i}`);
    recording.pause();
    await sleep(5);
    recording.resume();
  }
  await press('low', guild.A);
  await until(() => guild.A.heard.length > 5, 'audio');
});

test('/leave mid-visit stays gone', async () => {
  await visits.joinToStay(guild.A);
  await press('low', guild.B);
  await until(() => guild.B.heard.length > 5, 'B playing');
  visits.cancelVisits(guild.id);
  recorder.stopRecording(guild.id);
  connections.get(guild.id).destroy();
  await sleep(1500);
  assert.equal(connections.has(guild.id), false);
  assert.equal(visits.isVisiting(guild.id), false);
  await press('low', guild.C);
  await until(() => guild.C.heard.length > 5, 'still usable afterwards');
});

test('/join mid-visit replaces the way home', async () => {
  await visits.joinToStay(guild.A);
  const before = recorder.getRecording(guild.id);
  await press('low', guild.B);
  await until(() => guild.B.heard.length > 5, 'B playing');
  await visits.joinToStay(guild.C);
  assert.equal(connections.get(guild.id).channel, guild.C);
  assert.equal(visits.isVisiting(guild.id), false);
  assert.notEqual(recorder.getRecording(guild.id), before);
});

test('a failed move goes home and reports why', { timeout: 40000 }, () => quiet(async () => {
  await visits.joinToStay(guild.A);
  settings.failMovesTo.add(guild.B.id);
  const request = await press('low', guild.B);
  await until(async () => (await request.get()).val()?.error, 'error note', 20000);
  assert.match((await request.get()).val().error, /connect/);
  await until(() => returned.length > 0, 'home');
  assert.equal(connections.get(guild.id).joinConfig.channelId, guild.A.id);
}));

test('refuses bad requests and says why', () => quiet(async () => {
  await visits.joinToStay(guild.A);
  await addClip('junk', Buffer.from('this is not audio'));
  await addClip('playlist', Buffer.from(`#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\n${path.join(tmp, 'x.wav')}\n#EXT-X-ENDLIST\n`));
  guild.C.humans = 0;
  const cases = [
    [await press('junk', guild.A), /loaded/],
    [await press('playlist', guild.A), /loaded/],
    [await press('../../escape', guild.A), /loaded/],
    [await press('low', guild.C), /Join the voice channel/],
    [await press('low', { id: '999999' }), /from a voice channel/],
    [await press('junk', guild.B), /loaded/],
  ];
  for (const [request, message] of cases) {
    await until(async () => message.test((await request.get()).val()?.error ?? ''), String(message));
  }
  const stale = await press('low', guild.A, Date.now() - 20000);
  await until(async () => !(await stale.get()).exists(), 'stale request cleared');
  await sleep(300);
  assert.equal(guild.A.heard.length, 0);
  assert.deepEqual(settings.moves, [guild.A.id], 'never left for a broken clip');
}));

test('files unused for a day are deleted, and playing keeps them', async () => {
  await visits.joinToStay(guild.A);
  await until(() => fs.existsSync(cached('low')) && fs.existsSync(cached('high')), 'pre-download');
  const old = new Date(Date.now() - 25 * 3600 * 1000);
  fs.utimesSync(cached('low'), old, old);
  fs.utimesSync(cached('high'), old, old);
  await press('low', guild.A);
  await until(() => guild.A.heard.length > 5, 'playing');
  await sweep();
  assert.equal(fs.existsSync(cached('low')), true);
  assert.equal(fs.existsSync(cached('high')), false);
  await press('high', guild.A);
  await until(() => fs.existsSync(cached('high')), 'downloaded again');
});

/** Stands in for myinstants.com. */
async function withMyInstants(run) {
  const original = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init) => {
    const file = /^https:\/\/www\.myinstants\.com\/media\/sounds\/(.+)$/.exec(String(url))?.[1];
    if (!file) return original(url, init);
    requests.push(file);
    assert.equal(init.redirect, 'error');
    if (file === 'boom.mp3') return new Response(wav(600, 0.6));
    if (file === 'Boom.mp3') return new Response(wav(900, 0.6));
    if (file === 'big.mp3') return new Response(Buffer.alloc(2 * 1024 * 1024 + 1));
    if (file === 'page.mp3') return new Response('<html>not audio</html>');
    if (file === 'moved.mp3') throw new TypeError('fetch failed');
    return new Response('', { status: 404 });
  };
  try { await run(requests); } finally { globalThis.fetch = original; }
}
const pressInstant = (instant, channel, name = 'A sound') =>
  db.ref(`plays/${guild.id}`).push({ instant, name, channelId: channel.id, at: Date.now() });

test('MyInstants sounds play, are recorded, and are only downloaded once', () => withMyInstants(async (requests) => {
  await visits.joinToStay(guild.A);
  await pressInstant('boom.mp3', guild.A, 'Vine boom');
  await until(() => guild.A.heard.length > 20, 'audio');
  assert.ok(strength(guild.A, 600, 3, 15) > 4000);
  const history = async () => Object.values((await db.ref(`history/${guild.id}`).get()).val() ?? {});
  await until(async () => (await history()).length === 1, 'history');
  const { at, ...entry } = (await history())[0];
  assert.deepEqual(entry, { instant: 'boom.mp3', name: 'Vine boom', channel: 'A' });

  await sleep(500);
  const from = guild.A.heard.length;
  await pressInstant('boom.mp3', guild.A);
  await until(() => guild.A.heard.length > from + 10, 'again');
  assert.deepEqual(requests, ['boom.mp3']);
  await sleep(600);
  const other = guild.A.heard.length;
  await pressInstant('Boom.mp3', guild.A);
  await until(() => guild.A.heard.length > other + 20, 'the one with other capitals');
  assert.ok(strength(guild.A, 900, other + 3, 15) > 4000, 'not mistaken for the first');
}));

test('MyInstants sounds that are missing, moved, too large, not audio or misnamed are refused', () =>
  quiet(() => withMyInstants(async (requests) => {
    await visits.joinToStay(guild.A);
    const files = ['none.mp3', 'moved.mp3', 'big.mp3', 'page.mp3'];
    for (const file of files) {
      const request = await pressInstant(file, guild.A);
      await until(async () => /loaded/.test((await request.get()).val()?.error ?? ''), file);
    }
    for (const file of ['../x.mp3', 'https://example.com/a.mp3', 'a.exe']) {
      const request = await pressInstant(file, guild.A);
      await until(async () => (await request.get()).val()?.error, file);
    }
    assert.deepEqual(requests, files, 'nothing else was asked for');
    assert.equal(guild.A.heard.length, 0);
  })));

// --- The message with buttons ---

const { default: buttonsCommand } = require('../dist/commands/soundboardButtons');
const { handleButtonBoardPress, isButtonBoardPress } = require('../dist/soundboard/buttonBoard');

const allLabels = (message) => message.components.map((row) => row.toJSON().components.map((button) => button.label));
/** Without the last row, for turning pages and closing. */
const labels = (message) => allLabels(message).slice(0, -1);
const findButton = (message, text) =>
  message.components.flatMap((row) => row.toJSON().components).find((button) => button.label.includes(text));
async function postBoard() {
  let message;
  await buttonsCommand.execute({ guildId: guild.id, user: { id: '111111' }, reply: async (reply) => { message = reply; } });
  assert.equal(message.ephemeral, true, 'only they see it');
  return message;
}
/** Presses a button on the message, which changes as it would on Discord. */
async function pressButton(message, text, channel, isPrivate = true) {
  const { custom_id: customId, disabled } = findButton(message, text);
  assert.ok(isButtonBoardPress(customId) && !disabled);
  const told = [];
  let edits = 0;
  let closed = false;
  await handleButtonBoardPress({
    customId, guildId: guild.id, inCachedGuild: () => true, user: { id: '111111' },
    message: { components: message.components, flags: { has: () => isPrivate } },
    deleteReply: async () => { closed = true; },
    member: { displayName: 'Nick', user: { username: 'nick' }, voice: { channel } },
    deferUpdate: async () => {},
    followUp: async (reply) => { assert.ok(reply.ephemeral); told.push(reply.content); },
    editReply: async (next) => { edits++; Object.assign(message, next); },
  });
  return { told, edits, closed };
}

test('a button plays its sound where the person is, and is recorded', async () => {
  const message = await postBoard();
  assert.deepEqual(labels(message), [['🔊 high', '🔊 low']]);
  assert.deepEqual(await pressButton(message, 'low', guild.A), { told: [], edits: 0, closed: false });
  await until(() => guild.A.heard.length > 20, 'audio');
  assert.ok(strength(guild.A, 450, 3, 15) > 4000);
  const history = async () => Object.values((await db.ref(`history/${guild.id}`).get()).val() ?? {});
  await until(async () => (await history()).length === 1, 'history');
  const { at, ...entry } = (await history())[0];
  assert.deepEqual(entry, { clipId: 'low', name: 'low', by: 'Nick (@nick)', channel: 'A' });
});

test('the buttons say what went wrong, and catch up with changed sounds', () => quiet(async () => {
  const message = await postBoard();
  const outside = await pressButton(message, 'low', null);
  assert.match(outside.told[0], /Join a voice channel/);
  assert.equal(outside.edits, 0);

  await db.ref().update({ [`clips/${guild.id}/low`]: null, [`audio/${guild.id}/low`]: null });
  await db.ref(`clips/${guild.id}/high`).update({ name: 'renamed', emoji: '🎺' });
  const deleted = await pressButton(message, 'low', guild.A);
  assert.match(deleted.told[0], /deleted/);
  assert.deepEqual(labels(message), [['🎺 renamed']]);

  await db.ref(`clips/${guild.id}`).remove();
  await pressButton(message, 'renamed', guild.A);
  assert.deepEqual(message.components, []);
  assert.match((await postBoard()).content, /no sounds yet/);
  assert.equal(guild.A.heard.length, 0);
}));

test('favourites come first, only for whoever chose them, and the message can be closed', async () => {
  await addClip('mid', wav(700, 0.2));
  await db.ref(`favourites/222222/${guild.id}/high`).set(true);
  const message = await postBoard();
  assert.deepEqual(labels(message), [['🔊 high', '🔊 low', '🔊 mid']]);

  await db.ref(`favourites/111111/${guild.id}`).set({ mid: true, gone: true });
  assert.deepEqual(labels(await postBoard()), [['🔊 mid', '🔊 high', '🔊 low']]);
  assert.equal((await pressButton(message, 'low', null, false)).edits, 0, 'a message for everyone stays as it is');
  assert.equal((await pressButton(message, 'low', null)).edits, 1, 'catches up');
  assert.deepEqual(labels(message), [['🔊 mid', '🔊 high', '🔊 low']]);
  assert.notEqual(findButton(message, 'mid').style, findButton(message, 'high').style);

  assert.deepEqual(await pressButton(message, 'Close', null), { told: [], edits: 0, closed: true });
  await db.ref('favourites').remove();
});

test('the buttons are in order, on pages when they do not all fit', async () => {
  const setClips = (count) => db.ref(`clips/${guild.id}`).set(Object.fromEntries(
    Array.from({ length: count }, (_, i) => [`c${i}`, { name: `Sound ${i}`, seconds: 1, size: 1, addedAt: 1, order: count - i }])
  ));
  await quiet(async () => {
    await setClips(20);
    assert.deepEqual(allLabels(await postBoard()).map((row) => row.length), [5, 5, 5, 5, 1]);

    await setClips(45);
    const message = await postBoard();
    assert.equal(labels(message)[0][0], '🔊 Sound 44');
    assert.deepEqual(allLabels(message)[4], ['◀ Previous', 'Page 1 of 3', 'Next ▶', 'Close']);
    assert.equal(findButton(message, 'Previous').disabled, true);
    await pressButton(message, 'Next', null);
    await pressButton(message, 'Next', null);
    assert.deepEqual(allLabels(message).map((row) => row.length), [5, 4]);
    assert.equal(findButton(message, 'Next').disabled, true);
    const ids = message.components.flatMap((row) => row.toJSON().components.map((button) => button.custom_id));
    assert.equal(new Set(ids).size, ids.length, 'Discord refuses repeated IDs');

    await setClips(30);
    await pressButton(message, 'Previous', null);
    assert.deepEqual(allLabels(message).at(-1), ['◀ Previous', 'Page 2 of 2', 'Next ▶', 'Close']);

    const id = 'x'.repeat(64);
    await db.ref(`clips/${guild.id}`).set({ [id]: { name: '😀'.repeat(30), emoji: '👨‍👩‍👧‍👦'.repeat(2), addedAt: 1 } });
    const { label, custom_id: customId } = findButton(await postBoard(), '😀');
    assert.ok(label.length <= 80 && label.isWellFormed() && customId.length <= 100, label);
    await sleep(100);
  });
});

// --- Who may change sounds ---

const { ensureManagerRole, giveManagerRole, MANAGER_ROLE_NAME } = require('../dist/soundboard/managerRole');
const settingsStore = require('../dist/store/settingsStore');

/** Asks as the Activity would, and waits for the bot's answer. */
async function askAccess(uid, code) {
  const answer = db.ref(`access/${guild.id}/${uid}`);
  await answer.remove();
  await db.ref(`checks/${guild.id}/${uid}`).set({ at: Date.now(), ...(code && { code }) });
  await until(async () => (await answer.get()).exists(), 'answer');
  assert.equal((await db.ref(`checks/${guild.id}/${uid}`).get()).exists(), false, 'the code is not left behind');
  return (await answer.get()).val();
}

/** Discord's sign-in: code "for-<user ID>" belongs to that user, anything else is refused. */
async function withDiscordSignIn(run) {
  const original = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith('https://discord.com/')) return original(url, init);
    requests.push(String(url));
    if (String(url).endsWith('/oauth2/token')) {
      const body = new URLSearchParams(init.body);
      assert.equal(body.get('client_secret'), 'shh');
      const user = /^for-(\d+)$/.exec(body.get('code'))?.[1];
      return user ? Response.json({ access_token: user }) : Response.json({ error: 'invalid_grant' }, { status: 400 });
    }
    return Response.json({ id: init.headers.Authorization.replace('Bearer ', '') });
  };
  try { await run(requests); } finally { globalThis.fetch = original; }
}

test('the manager role is created once, and found again after a rename or lost settings', async () => {
  const both = await Promise.all([ensureManagerRole(guild), ensureManagerRole(guild)]);
  assert.equal(guild.roles.cache.size, 1);
  assert.equal(both[0].role, both[1].role);
  assert.deepEqual(both[0].role.permissions, []);
  assert.equal(both[0].role.name, MANAGER_ROLE_NAME);

  both[0].role.name = 'DJs';
  assert.deepEqual(await ensureManagerRole(guild), { role: both[0].role, created: false });
  both[0].role.name = MANAGER_ROLE_NAME;
  settingsStore.setSoundboardRole(guild.id, 'gone');
  assert.equal((await ensureManagerRole(guild)).created, false);

  guild.roles.cache.clear();
  assert.equal((await ensureManagerRole(guild)).created, true, 'made again after being deleted');
});

test('the manager role can be given by user ID, and is created if missing', async () => {
  assert.equal(await giveManagerRole(guild, '111111'), null, 'not in the server');
  assert.equal(guild.roles.cache.size, 0, 'nothing created for a wrong ID');

  guild.memberRoles.set('111111', []);
  const { role, alreadyHad } = await giveManagerRole(guild, '111111');
  assert.equal(alreadyHad, false);
  assert.equal(role.name, MANAGER_ROLE_NAME);
  assert.deepEqual(guild.memberRoles.get('111111'), [role.id]);
  assert.equal(settingsStore.getGuildSettings(guild.id).soundboardRoleId, null, "the bot's settings are left alone");

  assert.equal((await giveManagerRole(guild, '111111')).alreadyHad, true);
  assert.deepEqual(guild.memberRoles.get('111111'), [role.id]);
  assert.equal(guild.roles.cache.size, 1);
});

test('only members with the role may change sounds', () => quiet(() => withDiscordSignIn(async (requests) => {
  assert.equal((await askAccess('u1')).reason, 'sign-in');
  assert.equal((await askAccess('u1', 'for-111111')).reason, 'no-role');

  const { role } = await ensureManagerRole(guild);
  assert.equal((await askAccess('u1')).reason, 'role', 'not a member at all');
  guild.memberRoles.set('111111', []);
  assert.deepEqual({ ...(await askAccess('u1')), at: 0 }, {
    canEdit: false, reason: 'role', role: MANAGER_ROLE_NAME, name: 'Nick 111111 (@user111111)', at: 0,
  });

  guild.memberRoles.set('111111', [role.id]);
  const signIns = requests.length;
  const granted = await askAccess('u1');
  assert.equal(granted.canEdit, true);
  assert.equal(granted.reason, undefined);
  assert.ok(Math.abs(granted.at - Date.now()) < 5000);
  assert.equal(requests.length, signIns, 'remembered, without signing in again');

  guild.memberRoles.set('111111', []);
  assert.equal((await askAccess('u1')).canEdit, false, 'taken away with the role');

  assert.equal((await askAccess('u2', 'made-up')).reason, 'error');
  assert.equal((await askAccess('u2')).reason, 'sign-in', 'a bad code links nobody');
})));

// --- Who played what ---

test('plays are recorded with who and where, without naming private channels', async () => {
  const history = async () => Object.values((await db.ref(`history/${guild.id}`).get()).val() ?? {});
  guild.memberRoles.set('111111', []);
  await db.ref('links').update({ known: '111111', left: '222222' });
  guild.B.hidden = true;
  await visits.joinToStay(guild.A);
  const playAs = async (channel, uid) => {
    const before = (await history()).length;
    await db.ref(`plays/${guild.id}`).push({ clipId: 'low', channelId: channel.id, at: Date.now(), ...(uid && { uid }) });
    await until(async () => (await history()).length > before, 'history');
    const { at, ...entry } = (await history()).at(-1);
    assert.ok(Math.abs(at - Date.now()) < 5000);
    return entry;
  };
  const played = { clipId: 'low', name: 'low' };
  assert.deepEqual(await playAs(guild.A, 'known'), { ...played, by: 'Nick 111111 (@user111111)', channel: 'A' });
  assert.deepEqual(await playAs(guild.A, 'left'), { ...played, channel: 'A' });
  assert.deepEqual(await playAs(guild.A), { ...played, channel: 'A' });
  assert.deepEqual(await playAs(guild.B, 'known'), { ...played, by: 'Nick 111111 (@user111111)' });
});

test('sounds that fail to play are not recorded, and old history is deleted', () => quiet(async () => {
  const history = db.ref(`history/${guild.id}`);
  const changes = db.ref(`changes/${guild.id}`);
  const daysAgo = (days) => ({ name: 'x', at: Date.now() - days * 86400_000 });
  await history.set({ old: daysAgo(7.1), recent: daysAgo(6.9) });
  await changes.set({ old: daysAgo(60.1), recent: daysAgo(59.9) });
  startPlayListener({ ...client, guilds: { cache: new Map([[guild.id, guild]]) } });
  await until(async () => !(await history.child('old').get()).exists() && !(await changes.child('old').get()).exists(), 'trimmed');
  assert.deepEqual(Object.keys((await changes.get()).val()), ['recent']);
  await addClip('junk', Buffer.from('this is not audio'));
  const request = await db.ref(`plays/${guild.id}`).push({ clipId: 'junk', channelId: guild.A.id, at: Date.now() });
  await until(async () => (await request.get()).val()?.error, 'error note');
  await sleep(200);
  assert.deepEqual(Object.keys((await history.get()).val()), ['recent']);
}));
