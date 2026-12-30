import './proxy';
import { Common, DiscordSDK, Events } from '@discord/embedded-app-sdk';
import Sortable from 'sortablejs';
import { canEdit, requireAccess, requireMember, startAccess } from './access';
import { makeButton, makeCorner, makeSpan } from './cards';
import { attempt, element, errorMessage, formatSeconds, showToast, simplify } from './dom';
import {
  DEFAULT_EMOJI,
  closeEditor,
  isEditorOpen,
  openEditor,
  pauseEditor,
  resumeEditor,
  setFile,
  setUpEditor,
} from './editor';
import * as firebase from './firebase';
import type { Clip } from './firebase';
import { closeHistory, setUpHistory } from './history';
import { getInstantAudio, getInstants, loadInstants } from './instants';
import type { Instant } from './instants';
import * as sound from './sound';

const CONNECT_TIMEOUT_MS = 15_000;
const BOT_TIMEOUT_MS = 5000;
const SEARCH_DELAY_MS = 400;
/** How long a sound of unknown length is marked as played. */
const PICKED_MS = 1500;

type Tab = 'board' | 'trending';

const searchInput = element<HTMLInputElement>('search');
const manageButton = element<HTMLButtonElement>('manage');
const historyButton = element<HTMLButtonElement>('open-history');
const tools = element('tools');
const hint = element('hint');
const notice = element('notice');
const clipList = element('clips');
const tabBar = element('tabs');
const tabs: Record<Tab, HTMLButtonElement> = { board: element('tab-board'), trending: element('tab-trending') };
const trending = element('trending');
const instantList = element('instants');
const moreButton = element<HTMLButtonElement>('more');

let guildId = '';
let channelId = '';
let clips: Clip[] | null = null;
let connected = false;
let tab: Tab = 'board';
/** What's in the search box of the tab that isn't open. */
let otherSearch = '';
/** What the Trending tab is showing: a search on MyInstants, or what's trending if it's empty. */
let instantSearch = '';
let searchTimer: number | undefined;
let managing = false;
/** In Discord's small floating window, which only has room for playing. */
let inPip = false;
let dragging = false;
let sortable: Sortable;
/** Who this is on Discord. Favourites are kept under it, so they're the same on every device. */
let userId: string | null = null;
let favourites = new Set<string>();
let instantFavourites: Instant[] = [];
/** How many presses of each sound the bot hasn't picked up yet. */
const sending = new Map<string, number>();
/** When the bot last picked up each sound that should still be playing. */
const playing = new Map<string, number>();
/** Audio already fetched, so listening again doesn't use up the free download quota. */
const audioCache = new Map<string, string>();

function showNotice(message: string, isError = false): void {
  notice.textContent = message;
  notice.classList.toggle('error', isError);
  notice.hidden = !message;
}

/** Firebase holds writes until it's back online, but a sound shouldn't play a minute late. */
function requireConnection(): void {
  if (!connected) throw new Error("You're offline. Try again when the soundboard has reconnected.");
}

async function getAudio(clip: Clip): Promise<ArrayBuffer> {
  const key = `${clip.id}-${clip.addedAt}`;
  let base64 = audioCache.get(key);
  if (!base64) {
    requireConnection();
    base64 = await firebase.getAudio(guildId, clip.id);
    audioCache.set(key, base64);
  }
  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)).buffer;
}

const isManaging = () => managing && !inPip;

function makeCard(clip: Clip): HTMLLIElement {
  const item = document.createElement('li');
  item.dataset.id = clip.id;

  const main = makeButton(
    'main',
    isManaging() ? `Edit ${clip.name}` : `Play ${clip.name} in voice`,
    `main:${clip.id}`,
    () => (isManaging() ? openEditor(clip) : void playInVoice(clip.id, { clipId: clip.id }, clip.seconds))
  );
  const length = document.createElement('small');
  length.textContent = formatSeconds(clip.seconds);
  main.append(makeSpan('emoji', clip.emoji ?? DEFAULT_EMOJI), makeSpan('title', clip.name), length);
  item.append(main);

  if (isManaging()) {
    if (isSearching()) return item;
    const handle = makeCorner('drag', `Move ${clip.name}. Drag it or use the arrow keys`, `drag:${clip.id}`, () => {});
    handle.addEventListener('keydown', (event) => {
      const step = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[event.key];
      if (!step) return;
      event.preventDefault();
      moveBy(clip, step);
    });
    item.append(handle);
    return item;
  }

  item.classList.toggle('sending', sending.has(clip.id));
  const startedAt = playing.get(clip.id);
  if (startedAt !== undefined) {
    item.classList.add('playing');
    item.style.setProperty('--length', `${clip.seconds}s`);
    // Negative: how far along it already is.
    item.style.setProperty('--started', `${startedAt - Date.now()}ms`);
  }
  if (inPip) {
    // Long names are cut short there.
    main.title = clip.name;
    return item;
  }

  const isFavourite = favourites.has(clip.id);
  item.append(
    makeListen(clip.id, clip.name, () => getAudio(clip)),
    makeStar(clip.id, clip.name, isFavourite, (user) => firebase.setFavourite(user, guildId, clip.id, !isFavourite))
  );
  return item;
}

function makeStar(key: string, name: string, on: boolean, toggle: (userId: string) => Promise<void>): HTMLButtonElement {
  const label = on ? `Remove ${name} from your favourites` : `Add ${name} to your favourites`;
  const star = makeCorner('star', label, `star:${key}`, () => void changeFavourite(toggle));
  star.classList.add('low', 'star');
  star.classList.toggle('on', on);
  return star;
}

function makeListen(key: string, name: string, fetchAudio: () => Promise<ArrayBuffer>): HTMLButtonElement {
  const listening = sound.isPlaying(key);
  const button = makeCorner(
    listening ? 'stop' : 'listen',
    listening ? `Stop listening to ${name}` : `Listen to ${name} yourself`,
    `listen:${key}`,
    () => void listenAlone(key, fetchAudio)
  );
  button.classList.toggle('on', listening);
  return button;
}

function makeInstantCard(instant: Instant): HTMLLIElement {
  const { file, name, color } = instant;
  const key = `instant:${file}`;
  const item = document.createElement('li');
  const main = makeButton('main', `Play ${name} in voice`, `main:${key}`, () =>
    void playInVoice(key, { instant: file, name })
  );
  const button = makeSpan('instant-button', '');
  button.style.setProperty('--color', color);
  main.append(button, makeSpan('title', name));
  main.title = name;
  item.append(main);
  item.classList.toggle('sending', sending.has(key));
  item.classList.toggle('picked', playing.has(key));
  if (inPip) return item;

  const isFavourite = instantFavourites.some((favourite) => favourite.file === file);
  item.append(
    makeListen(key, name, async () => (await getInstantAudio(file)).arrayBuffer()),
    makeStar(key, name, isFavourite, (user) => firebase.setInstantFavourite(user, instant, !isFavourite))
  );
  if (canEdit()) {
    const add = makeCorner('add', `Add ${name} to the soundboard`, `add:${key}`, () => void addInstant(instant));
    add.classList.add('low', 'left');
    item.append(add);
  }
  return item;
}

/** Opens the window for adding a sound, with this one filled in. */
async function addInstant({ file, name }: Instant): Promise<void> {
  await attempt(async () => {
    requireConnection();
    const [blob] = await Promise.all([getInstantAudio(file), requireAccess()]);
    // It may have taken a while.
    if (inPip || isEditorOpen()) return;
    sound.stop();
    openEditor(null, new File([blob], file, { type: blob.type }), name);
  });
}

// The search box isn't shown in the small window, so what's in it doesn't count there.
const getSearch = () => (inPip ? '' : searchInput.value.trim());
const isSearching = () => getSearch() !== '';

function render(): void {
  // Cards can't be replaced mid-drag. Dropping them renders again.
  if (!clips || dragging) return;
  const focusedKey = (document.activeElement as HTMLElement | null)?.dataset.key;

  const isBoard = tab === 'board';
  tabBar.hidden = false;
  tabs.board.setAttribute('aria-pressed', String(isBoard));
  tabs.trending.setAttribute('aria-pressed', String(!isBoard));
  historyButton.hidden = false;
  manageButton.hidden = !isBoard;
  clipList.hidden = !isBoard;
  trending.hidden = isBoard;
  if (isBoard) renderBoard(clips);
  else renderTrending();

  if (focusedKey) {
    [...document.querySelectorAll<HTMLElement>('.sounds [data-key]')].find((node) => node.dataset.key === focusedKey)?.focus();
  }
}

function renderTrending(): void {
  document.body.classList.remove('managing');
  tools.hidden = true;
  searchInput.hidden = false;

  const list = getInstants(instantSearch);
  const sounds = withFavourites(list?.sounds ?? []);
  instantList.replaceChildren(...sounds.map(makeInstantCard));
  moreButton.hidden = !list || (!list.error && (!list.hasMore || list.sounds.length === 0));
  moreButton.disabled = list?.loading === true;
  moreButton.textContent = list?.loading ? 'Loading…' : list?.error ? (list.sounds.length > 0 ? "Couldn't load more. Try again" : 'Try again') : 'Show more';

  if (!connected) showNotice('Reconnecting…');
  else if (sounds.length > 0 && (!list?.error || list.sounds.length > 0)) showNotice('');
  else if (list?.error) showNotice(list.error, true);
  else showNotice(!list || list.loading ? 'Loading…' : `Nothing on MyInstants matches “${instantSearch}”.`);
}

/** Favourites first: all of them, or the ones a search is about. */
function withFavourites(sounds: Instant[]): Instant[] {
  const found = new Set(sounds.map(({ file }) => file));
  const first = instantFavourites.filter(
    ({ file, name }) => found.has(file) || simplify(name).includes(simplify(instantSearch))
  );
  const files = new Set(first.map(({ file }) => file));
  return [...first, ...sounds.filter(({ file }) => !files.has(file))];
}

/** Loads more as the end of the list comes near. After an error it takes a press. */
const endWatcher = new IntersectionObserver(
  ([{ isIntersecting }]) => {
    const list = getInstants(instantSearch);
    if (isIntersecting && connected && list && !list.error) void loadMore();
  },
  // Without a root, the margin doesn't count inside Discord's frame.
  { root: document, rootMargin: '0px 0px 400px' }
);

async function loadMore(): Promise<void> {
  await loadInstants(instantSearch, render);
  watchEnd();
}

/** Looks again, since the end may still be near without having moved in or out of view. */
function watchEnd(): void {
  endWatcher.disconnect();
  endWatcher.observe(moreButton);
}

function openTab(next: Tab): void {
  if (tab === next) return;
  // Rearranging and editing are only for the soundboard's own sounds.
  managing = false;
  clearTimeout(searchTimer);
  tab = next;
  [searchInput.value, otherSearch] = [otherSearch, searchInput.value];
  searchInput.placeholder = tab === 'board' ? 'Search sounds' : 'Search MyInstants';
  searchInput.setAttribute('aria-label', searchInput.placeholder);
  render();
  window.scrollTo(0, 0);
  if (tab === 'trending') searchInstants();
}

function searchInstants(): void {
  instantSearch = searchInput.value.trim().toLowerCase();
  // An answer for an earlier search only fills in that search's list.
  if (getInstants(instantSearch)) {
    render();
    watchEnd();
  } else void loadMore();
}

function onSearch(): void {
  if (tab === 'board') {
    render();
    return;
  }
  clearTimeout(searchTimer);
  searchTimer = setTimeout(searchInstants, SEARCH_DELAY_MS);
}

function renderBoard(clips: Clip[]): void {
  const typed = getSearch();
  const shown = clips.filter((clip) => simplify(clip.name).includes(simplify(typed)) || clip.emoji === typed);
  // Not while managing, which arranges the order everyone else sees.
  if (!isManaging()) shown.sort((a, b) => Number(favourites.has(b.id)) - Number(favourites.has(a.id)));
  clipList.replaceChildren(...shown.map(makeCard));

  document.body.classList.toggle('managing', isManaging());
  sortable.option('disabled', !isManaging() || isSearching());
  tools.hidden = !managing;
  hint.textContent = isSearching() ? 'Clear the search to rearrange.' : 'Select a sound to edit it. Drag to rearrange.';
  hint.hidden = clips.length === 0;
  searchInput.hidden = clips.length === 0 && !isSearching();
  manageButton.textContent = managing ? 'Done' : 'Manage';

  if (!connected) showNotice('Reconnecting…');
  else if (clips.length === 0) {
    showNotice(
      inPip
        ? 'No sounds yet. Open the soundboard to add some.'
        : managing
          ? 'No sounds yet. Add the first one.'
          : 'No sounds yet. Press Manage to add some.'
    );
  } else showNotice(shown.length === 0 ? `No sounds match “${typed}”.` : '');
}

/** Asks the bot to play a sound. Without its length, how far along it is can't be shown. */
async function playInVoice(key: string, what: firebase.Playable, seconds?: number): Promise<void> {
  await attempt(async () => {
    requireConnection();
    sending.set(key, (sending.get(key) ?? 0) + 1);
    render();

    let answered = false;
    const settle = () => {
      if (answered) return false;
      answered = true;
      clearTimeout(timer);
      const left = (sending.get(key) ?? 1) - 1;
      if (left > 0) sending.set(key, left);
      else sending.delete(key);
      render();
      return true;
    };
    const timer = setTimeout(() => {
      if (settle()) showToast("The bot isn't answering. It may be offline.", true);
    }, BOT_TIMEOUT_MS);

    try {
      await firebase.requestPlay(guildId, channelId, what, {
        pickedUp: () => {
          if (settle()) showProgress(key, seconds);
        },
        failed: (message) => {
          settle();
          playing.delete(key);
          render();
          showToast(message, true);
        },
      });
    } catch (err) {
      settle();
      throw err;
    }
  });
}

function showProgress(key: string, seconds?: number): void {
  const startedAt = Date.now();
  playing.set(key, startedAt);
  render();
  setTimeout(() => {
    // Unless it was pressed again since.
    if (playing.get(key) !== startedAt) return;
    playing.delete(key);
    render();
  }, seconds === undefined ? PICKED_MS : seconds * 1000);
}

async function listenAlone(key: string, fetchAudio: () => Promise<ArrayBuffer>): Promise<void> {
  if (sound.isPlaying(key)) {
    sound.stop();
    return;
  }
  await attempt(async () => {
    const started = sound.play(key, fetchAudio, render);
    render();
    await started;
  });
}

async function changeFavourite(change: (userId: string) => Promise<void>): Promise<void> {
  await attempt(async () => {
    requireConnection();
    if (!userId) await requireMember();
    // The bot links the sign-in before it answers, so it's known by now.
    if (!userId) throw new Error("The bot couldn't tell who you are. Please try again.");
    await change(userId);
  });
}

function watchFavourites(): void {
  let stop = () => {};
  firebase.watchUserId((next) => {
    if (next === userId) return;
    userId = next;
    favourites = new Set();
    instantFavourites = [];
    stop();
    stop = () => {};
    if (!next) return;
    const stops = [
      firebase.watchFavourites(next, guildId, (ids) => {
        favourites = ids;
        render();
      }),
      firebase.watchInstantFavourites(next, (instants) => {
        instantFavourites = instants;
        render();
      }),
    ];
    stop = () => stops.forEach((stopOne) => stopOne());
  });
}

async function saveOrder(ids: string[]): Promise<void> {
  const byId = new Map(clips?.map((clip) => [clip.id, clip]));
  const next = ids.flatMap((id) => byId.get(id) ?? []);
  // Anything added while dragging stays at the end.
  next.push(...(clips ?? []).filter((clip) => !ids.includes(clip.id)));

  await attempt(async () => {
    try {
      requireConnection();
      await requireAccess();
      await firebase.saveOrder(guildId, next);
    } finally {
      render();
    }
  });
}

function moveBy(clip: Clip, step: number): void {
  const ids = (clips ?? []).map(({ id }) => id);
  const from = ids.indexOf(clip.id);
  const to = from + step;
  if (from < 0 || to < 0 || to >= ids.length) return;
  ids.splice(to, 0, ...ids.splice(from, 1));
  void saveOrder(ids);
}

async function toggleManaging(): Promise<void> {
  if (managing) {
    managing = false;
    render();
    return;
  }
  manageButton.disabled = true;
  await attempt(async () => {
    requireConnection();
    await requireAccess();
    // Unless the other tab was opened meanwhile.
    if (tab !== 'board') return;
    sound.stop();
    managing = true;
  });
  manageButton.disabled = false;
  render();
}

function listen(): void {
  setUpEditor({
    guildId,
    clips: () => clips ?? [],
    getAudio,
    requireAccess: async () => {
      requireConnection();
      return requireAccess();
    },
  });
  setUpHistory(guildId);

  sortable = Sortable.create(clipList, {
    dataIdAttr: 'data-id',
    animation: 150,
    ghostClass: 'ghost',
    // Its own dragging, which works the same by touch and inside Discord.
    forceFallback: true,
    fallbackTolerance: 5,
    // On touch screens only the handle drags, so the page can still scroll.
    ...(matchMedia('(pointer: coarse)').matches && { handle: '.corner' }),
    onStart: () => { dragging = true; },
    onEnd: ({ oldIndex, newIndex }) => {
      const ids = sortable.toArray();
      // After the click that ends a drag, which would otherwise open the editor.
      setTimeout(() => {
        dragging = false;
        if (oldIndex === newIndex) render();
        else void saveOrder(ids);
      });
    },
  });
  clipList.addEventListener(
    'click',
    (event) => {
      if (dragging) event.stopPropagation();
    },
    true
  );

  searchInput.addEventListener('input', onSearch);
  tabs.board.addEventListener('click', () => openTab('board'));
  tabs.trending.addEventListener('click', () => openTab('trending'));
  moreButton.addEventListener('click', () => void loadMore());
  manageButton.addEventListener('click', () => void toggleManaging());
  element('add').addEventListener('click', () => openEditor(null));

  for (const type of ['dragover', 'dragleave', 'drop']) {
    document.addEventListener(type, (event) => {
      event.preventDefault();
      document.body.classList.toggle('over', type === 'dragover');
    });
  }
  document.addEventListener('drop', (event) => {
    const file = event.dataTransfer?.files[0];
    if (!file) return;
    if (isEditorOpen()) setFile(file);
    else if (managing) openEditor(null, file);
    else showToast(tab === 'board' ? 'Press Manage first to add sounds.' : 'Press Manage on the Soundboard tab first to add sounds.');
  });
}

function setPip(next: boolean): void {
  if (inPip === next) return;
  if (next) {
    // Open windows would cover it. An unfinished edit is back when it's full size again.
    pauseEditor();
    closeHistory();
  }
  inPip = next;
  document.body.classList.toggle('pip', inPip);
  render();
  window.scrollTo(0, 0);
  if (!next) resumeEditor();
}

function watchLayout(sdk: DiscordSDK): void {
  sdk
    .subscribe(Events.ACTIVITY_LAYOUT_MODE_UPDATE, ({ layout_mode }) => {
      setPip(layout_mode === Common.LayoutModeTypeObject.PIP);
    })
    .catch(() => {});
  // Lets sounds be played from the small window. Not on phones, where it's only for looking.
  sdk.commands.setConfig({ use_interactive_pip: true }).catch(() => {});
}

async function locate(): Promise<{ guildId: string | null; channelId: string | null; sdk: DiscordSDK | null }> {
  const query = new URLSearchParams(location.search);
  // With a frame_id, a test page is standing in for Discord.
  if (BUILD.emulators && !query.has('frame_id')) return { guildId: query.get('guild'), channelId: query.get('channel'), sdk: null };
  if (!query.has('frame_id')) {
    throw new Error('Open this from Discord: use /soundboard, or the Activities menu in a voice channel.');
  }
  const sdk = new DiscordSDK(BUILD.clientId);
  await sdk.ready();
  watchLayout(sdk);
  return { guildId: sdk.guildId, channelId: sdk.channelId, sdk };
}

async function start(): Promise<void> {
  const place = await locate();
  if (!place.guildId || !place.channelId) throw new Error('Open the soundboard from a voice channel in a server.');
  ({ guildId, channelId } = place as { guildId: string; channelId: string });

  const timer = setTimeout(() => {
    if (!clips) showNotice("Still connecting. The soundboard's database can't be reached yet.", true);
  }, CONNECT_TIMEOUT_MS);

  await firebase.signIn();
  listen();
  firebase.watchConnection((isConnected) => {
    if (connected === isConnected) return;
    connected = isConnected;
    render();
  });
  firebase.watchClips(
    guildId,
    (next) => {
      clearTimeout(timer);
      clips = next;
      render();
    },
    (err) => showNotice(errorMessage(err), true)
  );
  watchFavourites();
  startAccess({ guildId, sdk: place.sdk }, (allowed) => {
    // Whether sounds from MyInstants can be added.
    if (tab === 'trending') render();
    if (allowed || !managing) return;
    // The role was taken away, or the bot restarted and has to be asked again.
    requireAccess().catch((err) => {
      managing = false;
      closeEditor();
      render();
      showToast(errorMessage(err), true);
    });
  });
}

start().catch((err) => showNotice(errorMessage(err), true));
