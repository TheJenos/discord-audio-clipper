// What the Activity (or anyone else holding its public config) may do to the
// database. Run through `npm test`.
const fs = require('node:fs');
const path = require('node:path');
const { test, before, after, beforeEach } = require('node:test');
const { initializeTestEnvironment, assertFails, assertSucceeds } = require('@firebase/rules-unit-testing');
const { ref, get, set, update, push, serverTimestamp } = require('firebase/database');

const GUILD = '123456789012345678';
const CHANNEL = '223456789012345678';
let env, db, anon, player;

const clip = (over = {}) => ({ name: 'Airhorn', seconds: 1.5, size: 3, addedAt: serverTimestamp(), ...over });
let changes = 0;
/** A change to a clip along with its entry in the list of changes, as the Activity writes them. */
const logged = (database, id, writes, entry, { uid = 'someone', guild = GUILD } = {}) => {
  const change = `change${changes++}`;
  return update(ref(database), {
    ...writes,
    [`changes/${guild}/${change}`]: { clipId: id, by: 'Some One', at: serverTimestamp(), ...entry },
    [`lastChange/${guild}/${uid}`]: change,
  });
};
const upload = (database, id, meta = clip(), audio = 'AAAA', guild = GUILD) =>
  logged(database, id, { [`clips/${guild}/${id}`]: meta, [`audio/${guild}/${id}`]: audio }, { action: 'added', name: meta.name }, { guild });
const remove = (database, id, options) =>
  logged(database, id, { [`clips/${GUILD}/${id}`]: null, [`audio/${GUILD}/${id}`]: null }, { action: 'deleted', name: 'Airhorn' }, options);
const play = (over = {}) => ({ clipId: 'ok', channelId: CHANNEL, at: serverTimestamp(), ...over });
const instant = (over = {}) => ({ instant: 'vine-boom_x.1.mp3', name: 'Boom', channelId: CHANNEL, at: serverTimestamp(), ...over });

before(async () => {
  env = await initializeTestEnvironment({
    projectId: 'soundboard-rules-test',
    database: { host: '127.0.0.1', port: 9000, rules: fs.readFileSync(path.join(__dirname, '..', 'database.rules.json'), 'utf8') },
  });
  db = env.authenticatedContext('someone').database();
  player = env.authenticatedContext('player').database();
  anon = env.unauthenticatedContext().database();
});
/** What the bot writes, which skips the rules. */
const answer = (uid, value) =>
  env.withSecurityRulesDisabled((bot) => set(ref(bot.database(), `access/${GUILD}/${uid}`), value));
beforeEach(async () => {
  await env.clearDatabase();
  await answer('someone', { canEdit: true, name: 'Some One', role: 'R', at: Date.now() });
  await upload(db, 'ok');
});
after(() => env.cleanup());

test('managers can upload, list, download, play and delete', async () => {
  await assertSucceeds(get(ref(db, `clips/${GUILD}`)));
  await assertSucceeds(get(ref(db, `audio/${GUILD}/ok`)));
  await assertSucceeds(push(ref(db, `plays/${GUILD}`), play()));
  await assertSucceeds(upload(db, 'big', clip({ size: 2097152 }), 'A'.repeat(2796204)));
  await assertSucceeds(remove(db, 'ok'));
});

test('everyone else can list, download and play, but change nothing', async () => {
  const as = { uid: 'player' };
  const at = (child) => `clips/${GUILD}/ok/${child}`;
  await upload(db, 'two');
  const attempts = () => [
    () => logged(player, 'x', { [`clips/${GUILD}/x`]: clip(), [`audio/${GUILD}/x`]: 'AAAA' }, { action: 'added', name: 'Airhorn' }, as),
    () => logged(player, 'two', { [`clips/${GUILD}/two/name`]: 'Mine' }, { action: 'edited', name: 'Mine', was: 'Airhorn' }, as),
    () => set(ref(player, at('order')), 1),
    () => logged(player, 'ok', { [at('addedAt')]: serverTimestamp(), [`audio/${GUILD}/ok`]: 'BBBB' }, { action: 'edited', name: 'Airhorn', audio: true }, as),
    () => remove(player, 'ok', as),
  ];
  await assertSucceeds(get(ref(player, `clips/${GUILD}`)));
  await assertSucceeds(get(ref(player, `audio/${GUILD}/ok`)));
  await assertSucceeds(push(ref(player, `plays/${GUILD}`), play()));
  for (const attempt of attempts()) await assertFails(attempt());

  await answer('player', { canEdit: false, name: 'Some One', reason: 'role', at: Date.now() });
  for (const attempt of attempts()) await assertFails(attempt());
  await answer('player', { canEdit: true, name: 'Some One', at: Date.now() - 6 * 60_000 }); // ran out
  for (const attempt of attempts()) await assertFails(attempt());
  await answer('player', { canEdit: true, name: 'Some One', at: Date.now() }); // the same attempts, allowed
  for (const attempt of attempts()) await assertSucceeds(attempt());
  await assertFails(upload(db, 'x', clip(), 'AAAA', '999999999999999999')); // a manager, but in another server
});

test('nobody can give themselves access or see who anyone is', async () => {
  await assertFails(set(ref(player, `access/${GUILD}/player`), { canEdit: true, at: Date.now() }));
  await assertFails(set(ref(player, 'links/player'), '111111'));
  await assertSucceeds(get(ref(player, 'links/player')));
  await assertFails(get(ref(player, 'links/someone')));
  await assertFails(get(ref(player, 'links')));
  await assertFails(get(ref(player, `access/${GUILD}/someone`)));
  await assertSucceeds(get(ref(player, `access/${GUILD}/player`)));

  const check = { at: serverTimestamp() };
  await assertSucceeds(set(ref(player, `checks/${GUILD}/player`), { ...check, code: 'abc' }));
  await assertFails(get(ref(player, `checks/${GUILD}/player`)));
  await assertFails(set(ref(player, `checks/${GUILD}/someone`), check));
  await assertFails(set(ref(player, `checks/${GUILD}/player`), { ...check, userId: '111111' }));
  await assertFails(set(ref(anon, `checks/${GUILD}/player`), check));
});

test('managers can rename, add an emoji, reorder and replace the audio', async () => {
  const at = (child) => `clips/${GUILD}/ok/${child}`;
  const edit = (writes, entry) => logged(db, 'ok', writes, { action: 'edited', name: 'New', ...entry });
  await upload(db, 'two');
  await assertSucceeds(edit({ [at('name')]: 'New', [at('emoji')]: '👨‍👩‍👧‍👦' }, { was: 'Airhorn', emoji: true }));
  await assertSucceeds(edit({ [at('emoji')]: null }, { emoji: true }));
  await assertSucceeds(update(ref(db), { [at('order')]: 1, [`clips/${GUILD}/two/order`]: 0 }));
  await assertSucceeds(
    edit({ [at('addedAt')]: serverTimestamp(), [at('seconds')]: 9, [at('size')]: 4, [`audio/${GUILD}/ok`]: 'BBBB' }, { audio: true })
  );
  await assertFails(edit({ [at('emoji')]: 'x'.repeat(33) }, { emoji: true }));
  await assertFails(update(ref(db), { [at('order')]: 'first' }));
  await assertFails(edit({ [at('seconds')]: 5 })); // the audio is the same
  await assertFails(edit({ [`audio/${GUILD}/ok`]: 'CCCC' })); // the bot wouldn't notice
});

test('sounds cannot be changed without a true entry in the list of changes', async () => {
  const at = (child) => `clips/${GUILD}/ok/${child}`;
  const rename = { [at('name')]: 'New' };
  const entry = { action: 'edited', name: 'New', was: 'Airhorn' };
  await assertFails(update(ref(db), rename));
  await assertFails(update(ref(db), { [`clips/${GUILD}/x`]: clip(), [`audio/${GUILD}/x`]: 'AAAA' }));
  await assertFails(update(ref(db), { [`clips/${GUILD}/ok`]: null, [`audio/${GUILD}/ok`]: null }));
  await assertFails(logged(db, 'ok', rename, { ...entry, by: 'Someone Else' }));
  await assertFails(logged(db, 'ok', rename, { ...entry, action: 'added' }));
  await assertFails(logged(db, 'ok', rename, { ...entry, was: 'Other' }));
  await assertFails(logged(db, 'ok', rename, { action: 'edited', name: 'New' })); // hides the old name
  await assertFails(logged(db, 'ok', rename, { ...entry, audio: true }));
  await assertFails(logged(db, 'ok', rename, { ...entry, at: 1 }));
  await assertFails(logged(db, 'ok', { ...rename, [at('emoji')]: '🎺' }, entry)); // hides the emoji
  await assertFails(logged(db, 'ok', rename, entry, { uid: 'player' }));
  await upload(db, 'two');
  await assertFails(logged(db, 'two', rename, { action: 'edited', name: 'Airhorn' })); // about another clip
  await assertFails(logged(db, 'nothing', {}, { action: 'deleted', name: 'x' }));

  await assertSucceeds(logged(db, 'ok', rename, entry));
  const latest = `change${changes - 1}`;
  await assertFails(update(ref(db), { [at('name')]: 'Again' })); // the last entry doesn't count twice
  await assertFails(update(ref(db), { [at('name')]: 'Again', [`lastChange/${GUILD}/someone`]: latest }));
  await assertFails(set(ref(db, `changes/${GUILD}/${latest}`), null));
  await assertFails(set(ref(db, `changes/${GUILD}/${latest}/by`), 'Someone Else'));
});

test('only managers see changes, and only people in the server see plays', async () => {
  const [changesRef, historyRef] = [`changes/${GUILD}`, `history/${GUILD}`];
  await assertSucceeds(get(ref(db, changesRef)));
  await assertSucceeds(get(ref(db, historyRef)));
  await assertFails(get(ref(player, changesRef)));
  await assertFails(get(ref(player, historyRef)));
  await answer('player', { canEdit: false, reason: 'role', name: 'Player', at: Date.now() });
  await assertFails(get(ref(player, changesRef)));
  await assertSucceeds(get(ref(player, historyRef)));
  await answer('player', { canEdit: false, reason: 'role', at: Date.now() }); // not in the server
  await assertFails(get(ref(player, historyRef)));
  await assertFails(push(ref(db, historyRef), { name: 'fake', by: 'Player', at: serverTimestamp() }));
});

test('favourites belong to one Discord user, on any device', async () => {
  const mine = `favourites/111111/${GUILD}`;
  await assertFails(set(ref(player, `${mine}/ok`), true)); // not signed in to Discord
  await env.withSecurityRulesDisabled((bot) => update(ref(bot.database(), 'links'), { player: '111111', phone: '111111', someone: '222222' }));
  await assertSucceeds(set(ref(player, `${mine}/ok`), true));
  const phone = env.authenticatedContext('phone').database();
  await assertSucceeds(get(ref(phone, mine)));
  await assertSucceeds(set(ref(phone, `${mine}/ok`), null));
  await assertFails(set(ref(player, `${mine}/missing`), true));
  await assertFails(set(ref(player, `${mine}/ok`), 'x'));
  await assertFails(get(ref(db, mine)));
  await assertFails(set(ref(db, `${mine}/ok`), true));
});

test('MyInstants favourites belong to one Discord user, and must be well formed', async () => {
  await env.withSecurityRulesDisabled((bot) => set(ref(bot.database(), 'links/someone'), '111111'));
  const at = (user, file = 'vine-boom_x,1,mp3') => `instantFavourites/${user}/${file}`;
  const favourite = (over = {}) => ({ name: 'Boom', color: '#FF0000', at: serverTimestamp(), ...over });
  await assertSucceeds(set(ref(db, at('111111')), favourite()));
  await assertSucceeds(get(ref(db, 'instantFavourites/111111')));
  await assertFails(set(ref(db, at('222222')), favourite()));
  await assertFails(get(ref(db, 'instantFavourites/222222')));
  await assertFails(get(ref(player, 'instantFavourites/111111')));
  await assertFails(set(ref(player, at('111111')), null));
  await assertFails(set(ref(anon, at('111111')), favourite()));
  for (const file of ['x,exe', 'a b,mp3', ',mp3', `${'a'.repeat(201)},mp3`]) {
    await assertFails(set(ref(db, at('111111', file)), favourite()));
  }
  for (const over of [{ name: null }, { name: ' ' }, { name: 'x'.repeat(101) }, { color: 'red' }, { color: 'url(x)' }, { at: 5 }, { extra: 1 }]) {
    await assertFails(set(ref(db, at('111111')), favourite(over)));
  }
  await assertSucceeds(set(ref(db, at('111111')), null));
});

test('signed-out people can do nothing', async () => {
  await assertFails(get(ref(anon, `clips/${GUILD}`)));
  await assertFails(get(ref(anon, `audio/${GUILD}/ok`)));
  await assertFails(upload(anon, 'x'));
  await assertFails(push(ref(anon, `plays/${GUILD}`), play()));
  await assertFails(remove(anon, 'ok'));
});

test('nobody can list servers, or read all audio or plays at once', async () => {
  for (const place of ['/', 'clips', 'audio', 'plays', 'history', 'changes', 'favourites', 'lastChange', `audio/${GUILD}`, `plays/${GUILD}`]) await assertFails(get(ref(db, place)));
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

test('a clip and its audio cannot be separated', async () => {
  const added = { action: 'added', name: 'Airhorn' };
  await assertFails(logged(db, 'x', { [`clips/${GUILD}/x`]: clip() }, added));
  await assertFails(logged(db, 'x', { [`audio/${GUILD}/x`]: 'AAAA' }, added));
  await assertFails(logged(db, 'ok', { [`clips/${GUILD}/ok`]: null }, { action: 'deleted', name: 'Airhorn' }));
  await assertFails(set(ref(db, `audio/${GUILD}/ok`), null));
  await assertFails(set(ref(db, `clips/${GUILD}`), null));
});

test('plays must be well formed, current, and cannot be changed', async () => {
  const place = ref(db, `plays/${GUILD}`);
  await assertFails(push(place, play({ clipId: 'missing' })));
  await assertFails(push(place, play({ channelId: 'x' })));
  await assertFails(push(place, play({ at: Date.now() + 60000 })));
  await assertFails(push(place, play({ error: 'fake' })));
  await assertFails(push(place, play({ uid: 'player' }))); // as someone else
  await assertSucceeds(push(place, play({ uid: 'someone' })));
  await assertSucceeds(push(place, instant()));
  await assertFails(push(place, play({ clipId: null })));
  await assertFails(push(place, instant({ clipId: 'ok' })));
  await assertFails(push(place, instant({ name: null })));
  await assertFails(push(place, play({ name: 'Boom' })));
  for (const file of ['../x.mp3', 'a/b.mp3', 'https://example.com/a.mp3', 'a.mp3?x=.mp3', 'a.exe', '.mp3', 'a b.mp3', 5, `${'a'.repeat(201)}.mp3`]) {
    await assertFails(push(place, instant({ instant: file })));
  }
  for (const name of ['', '  ', 'x'.repeat(101), 5]) await assertFails(push(place, instant({ name })));
  const mine = await push(place, play());
  await assertFails(set(mine, play()));
  await assertFails(set(mine, null));
});
