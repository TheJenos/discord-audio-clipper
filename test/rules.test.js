// What the Activity (or anyone else holding its public config) may do to the
// database. Run through `npm test`.
const fs = require('node:fs');
const path = require('node:path');
const { test, before, after, beforeEach } = require('node:test');
const { initializeTestEnvironment, assertFails, assertSucceeds } = require('@firebase/rules-unit-testing');
const { ref, get, set, update, push, serverTimestamp } = require('firebase/database');

const GUILD = '123456789012345678';
const CHANNEL = '223456789012345678';
let env, db, anon;

const clip = (over = {}) => ({ name: 'Airhorn', seconds: 1.5, size: 3, addedAt: serverTimestamp(), ...over });
const upload = (database, id, meta = clip(), audio = 'AAAA', guild = GUILD) =>
  update(ref(database), { [`clips/${guild}/${id}`]: meta, [`audio/${guild}/${id}`]: audio });
const play = (over = {}) => ({ clipId: 'ok', channelId: CHANNEL, at: serverTimestamp(), ...over });

before(async () => {
  env = await initializeTestEnvironment({
    projectId: 'soundboard-rules-test',
    database: { host: '127.0.0.1', port: 9000, rules: fs.readFileSync(path.join(__dirname, '..', 'database.rules.json'), 'utf8') },
  });
  db = env.authenticatedContext('someone').database();
  anon = env.unauthenticatedContext().database();
});
beforeEach(async () => { await env.clearDatabase(); await upload(db, 'ok'); });
after(() => env.cleanup());

test('signed-in people can upload, list, download, play and delete', async () => {
  await assertSucceeds(get(ref(db, `clips/${GUILD}`)));
  await assertSucceeds(get(ref(db, `audio/${GUILD}/ok`)));
  await assertSucceeds(push(ref(db, `plays/${GUILD}`), play()));
  await assertSucceeds(upload(db, 'big', clip({ size: 2097152 }), 'A'.repeat(2796204)));
  await assertSucceeds(update(ref(db), { [`clips/${GUILD}/ok`]: null, [`audio/${GUILD}/ok`]: null }));
});

test('signed-out people can do nothing', async () => {
  await assertFails(get(ref(anon, `clips/${GUILD}`)));
  await assertFails(get(ref(anon, `audio/${GUILD}/ok`)));
  await assertFails(upload(anon, 'x'));
  await assertFails(push(ref(anon, `plays/${GUILD}`), play()));
  await assertFails(update(ref(anon), { [`clips/${GUILD}/ok`]: null, [`audio/${GUILD}/ok`]: null }));
});

test('nobody can list servers, or read all audio or plays at once', async () => {
  for (const place of ['/', 'clips', 'audio', 'plays', `audio/${GUILD}`, `plays/${GUILD}`]) await assertFails(get(ref(db, place)));
});

test('malformed or oversized uploads are refused', async () => {
  await assertFails(upload(db, 'x', clip({ name: '   ' })));
  await assertFails(upload(db, 'x', clip({ name: 'x'.repeat(61) })));
  await assertFails(upload(db, 'x', clip({ seconds: 61 })));
  await assertFails(upload(db, 'x', clip({ size: 2097153 })));
  await assertFails(upload(db, 'x', clip({ addedAt: 1 })));
  await assertFails(upload(db, 'x', clip({ extra: true })));
  await assertFails(upload(db, 'x', clip(), 'A'.repeat(2796205)));
  await assertFails(upload(db, 'x', clip(), 5));
  await assertFails(upload(db, 'x', clip(), 'AAAA', 'not-a-server'));
});

test('a clip and its audio cannot be separated or overwritten', async () => {
  await assertFails(set(ref(db, `clips/${GUILD}/x`), clip()));
  await assertFails(set(ref(db, `audio/${GUILD}/x`), 'AAAA'));
  await assertFails(set(ref(db, `clips/${GUILD}/ok`), null));
  await assertFails(set(ref(db, `audio/${GUILD}/ok`), null));
  await assertFails(upload(db, 'ok'));
  await assertFails(set(ref(db, `clips/${GUILD}`), null));
});

test('plays must be well formed, current, and cannot be changed', async () => {
  const place = ref(db, `plays/${GUILD}`);
  await assertFails(push(place, play({ clipId: 'missing' })));
  await assertFails(push(place, play({ channelId: 'x' })));
  await assertFails(push(place, play({ at: Date.now() + 60000 })));
  await assertFails(push(place, play({ error: 'fake' })));
  const mine = await push(place, play());
  await assertFails(set(mine, play()));
  await assertFails(set(mine, null));
});
