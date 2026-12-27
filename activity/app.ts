import './proxy';
import { Common, DiscordSDK, Events } from '@discord/embedded-app-sdk';
import Sortable from 'sortablejs';
import { requireAccess, requireMember, startAccess } from './access';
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
import * as sound from './sound';

const CONNECT_TIMEOUT_MS = 15_000;
const BOT_TIMEOUT_MS = 5000;

const searchInput = element<HTMLInputElement>('search');
const manageButton = element<HTMLButtonElement>('manage');
const historyButton = element<HTMLButtonElement>('open-history');
const tools = element('tools');
const hint = element('hint');
const notice = element('notice');
const clipList = element('clips');

let guildId = '';
let channelId = '';
let clips: Clip[] | null = null;
let connected = false;
let managing = false;
/** In Discord's small floating window, which only has room for playing. */
let inPip = false;
let dragging = false;
let sortable: Sortable;
/** Who this is on Discord. Favourites are kept under it, so they're the same on every device. */
let userId: string | null = null;
let favourites = new Set<string>();
/** How many presses of each clip the bot hasn't picked up yet. */
const sending = new Map<string, number>();
/** When the bot last picked up each clip that should still be playing. */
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

const ICONS = {
  listen: '<path d="M4 14v-2a8 8 0 0 1 16 0v2M4 14h3v6H5a1 1 0 0 1-1-1zM20 14h-3v6h2a1 1 0 0 0 1-1z"/>',
  stop: '<path d="M7 7h10v10H7z"/>',
  star: '<path d="m12 3.5 2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.5 9.7l5.9-.9z"/>',
  drag: '<path d="M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01" stroke-width="3"/>',
};

function makeButton(className: string, label: string, key: string, onClick: () => void): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.setAttribute('aria-label', label);
  button.dataset.key = key;
  button.addEventListener('click', onClick);
  return button;
}

function makeCorner(icon: keyof typeof ICONS, label: string, key: string, onClick: () => void): HTMLButtonElement {
  const button = makeButton('corner', label, key, onClick);
  button.title = label;
  button.innerHTML =
    '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
    `stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[icon]}</svg>`;
  return button;
}

function makeSpan(className: string, text: string): HTMLSpanElement {
  const span = document.createElement('span');
  span.className = className;
  span.textContent = text;
  return span;
}

const isManaging = () => managing && !inPip;

function makeCard(clip: Clip): HTMLLIElement {
  const item = document.createElement('li');
  item.dataset.id = clip.id;

  const main = makeButton(
    'main',
    isManaging() ? `Edit ${clip.name}` : `Play ${clip.name} in voice`,
    `main:${clip.id}`,
    () => (isManaging() ? openEditor(clip) : void playInVoice(clip))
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

  const listening = sound.isPlaying(clip.id);
  const listen = makeCorner(
    listening ? 'stop' : 'listen',
    listening ? `Stop listening to ${clip.name}` : `Listen to ${clip.name} yourself`,
    `listen:${clip.id}`,
    () => void listenAlone(clip)
  );
  listen.classList.toggle('on', listening);

  const isFavourite = favourites.has(clip.id);
  const star = makeCorner(
    'star',
    isFavourite ? `Remove ${clip.name} from your favourites` : `Add ${clip.name} to your favourites`,
    `star:${clip.id}`,
    () => void toggleFavourite(clip)
  );
  star.classList.add('star');
  star.classList.toggle('on', isFavourite);
  item.append(listen, star);
  return item;
}

// The search box isn't shown in the small window, so what's in it doesn't count there.
const getSearch = () => (inPip ? '' : searchInput.value.trim());
const isSearching = () => getSearch() !== '';

function render(): void {
  // Cards can't be replaced mid-drag. Dropping them renders again.
  if (!clips || dragging) return;
  const focusedKey = (document.activeElement as HTMLElement | null)?.dataset.key;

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
  manageButton.hidden = false;
  historyButton.hidden = false;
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

  if (focusedKey) {
    [...clipList.querySelectorAll<HTMLElement>('[data-key]')].find((node) => node.dataset.key === focusedKey)?.focus();
  }
}

async function playInVoice(clip: Clip): Promise<void> {
  await attempt(async () => {
    requireConnection();
    sending.set(clip.id, (sending.get(clip.id) ?? 0) + 1);
    render();

    let answered = false;
    const settle = () => {
      if (answered) return false;
      answered = true;
      clearTimeout(timer);
      const left = (sending.get(clip.id) ?? 1) - 1;
      if (left > 0) sending.set(clip.id, left);
      else sending.delete(clip.id);
      render();
      return true;
    };
    const timer = setTimeout(() => {
      if (settle()) showToast("The bot isn't answering. It may be offline.", true);
    }, BOT_TIMEOUT_MS);

    try {
      await firebase.requestPlay(guildId, channelId, clip.id, {
        pickedUp: () => {
          if (settle()) showProgress(clip);
        },
        failed: (message) => {
          settle();
          playing.delete(clip.id);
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

function showProgress(clip: Clip): void {
  const startedAt = Date.now();
  playing.set(clip.id, startedAt);
  render();
  setTimeout(() => {
    // Unless it was pressed again since.
    if (playing.get(clip.id) !== startedAt) return;
    playing.delete(clip.id);
    render();
  }, clip.seconds * 1000);
}

async function listenAlone(clip: Clip): Promise<void> {
  if (sound.isPlaying(clip.id)) {
    sound.stop();
    return;
  }
  await attempt(async () => {
    const started = sound.play(clip.id, () => getAudio(clip), render);
    render();
    await started;
  });
}

async function toggleFavourite(clip: Clip): Promise<void> {
  await attempt(async () => {
    requireConnection();
    if (!userId) await requireMember();
    // The bot links the sign-in before it answers, so it's known by now.
    if (!userId) throw new Error("The bot couldn't tell who you are. Please try again.");
    await firebase.setFavourite(userId, guildId, clip.id, !favourites.has(clip.id));
  });
}

function watchFavourites(): void {
  let stop = () => {};
  firebase.watchUserId((next) => {
    if (next === userId) return;
    userId = next;
    favourites = new Set();
    stop();
    stop = !next
      ? () => {}
      : firebase.watchFavourites(next, guildId, (ids) => {
          favourites = ids;
          render();
        });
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

  searchInput.addEventListener('input', render);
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
    else showToast('Press Manage first to add sounds.');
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
