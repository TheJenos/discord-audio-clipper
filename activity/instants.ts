import { errorMessage } from './dom';

// Sounds from myinstants.com: what's trending in Sri Lanka, or matches a
// search. It has no API, so this reads the names and files out of its pages.
// They're fetched through this site's own address (see netlify.toml), since
// Discord doesn't let an Activity reach others.

const TIMEOUT_MS = 15_000;
// The most MyInstants puts on a page is 36. Far fewer means it's the last one.
const FULL_PAGE = 30;
const MAX_NAME_LENGTH = 100;

export interface Instant {
  /** The file name on MyInstants, which is all the bot needs. */
  file: string;
  name: string;
  /** The color of its button there. */
  color: string;
}

export interface InstantList {
  sounds: Instant[];
  hasMore: boolean;
  loading: boolean;
  error: string;
}

const lists = new Map<string, InstantList & { pages: number }>();
const audio = new Map<string, Blob>();

function parse(html: string): Instant[] {
  // Never shown, so nothing in it loads or runs.
  const page = new DOMParser().parseFromString(html, 'text/html');
  return [...page.querySelectorAll('.instant')].flatMap((node) => {
    const press = node.querySelector('button.small-button')?.getAttribute('onclick') ?? '';
    // The same check as database.rules.json.
    const file = /\/media\/sounds\/([A-Za-z0-9._-]{1,200}\.mp3)['"]/.exec(press)?.[1];
    const name = node.querySelector('.instant-link')?.textContent?.trim().slice(0, MAX_NAME_LENGTH).trim();
    if (!file || !name) return [];
    const style = node.querySelector('.small-button-background')?.getAttribute('style') ?? '';
    return [{ file, name, color: /#[0-9a-f]{6}\b/i.exec(style)?.[0] ?? '#ff0000' }];
  });
}

async function request(path: string): Promise<Response> {
  try {
    return await fetch(path, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new Error("MyInstants can't be reached right now.");
  }
}

async function fetchPage(search: string, page: number): Promise<Instant[]> {
  const query = new URLSearchParams({ ...(search && { name: search }), page: String(page) });
  const response = await request(`/instants/${search ? 'search' : 'trending'}?${query}`);
  // How it says there's nothing (more). There's always something trending, though.
  if (response.status === 404 && (search || page > 1)) return [];
  const sounds = response.ok ? parse(await response.text()) : [];
  if (sounds.length === 0) throw new Error("MyInstants can't be reached right now.");
  return sounds;
}

/** What's been loaded for a search so far. An empty search is what's trending. */
export const getInstants = (search: string): InstantList | undefined => lists.get(search);

/** Loads the first page of a search, or the next one. */
export async function loadInstants(search: string, onChange: () => void): Promise<void> {
  const list = lists.get(search) ?? { sounds: [], hasMore: true, loading: false, error: '', pages: 0 };
  if (list.loading || !list.hasMore) return;
  lists.set(search, list);
  list.loading = true;
  list.error = '';
  onChange();
  try {
    const found = await fetchPage(search, list.pages + 1);
    list.pages++;
    list.hasMore = found.length >= FULL_PAGE;
    // The list can shift between pages, and some sounds share a file.
    const known = new Set(list.sounds.map(({ file }) => file));
    for (const instant of found) {
      if (known.has(instant.file)) continue;
      known.add(instant.file);
      list.sounds.push(instant);
    }
  } catch (err) {
    list.error = errorMessage(err);
  }
  list.loading = false;
  onChange();
}

export async function getInstantAudio(file: string): Promise<Blob> {
  let blob = audio.get(file);
  if (!blob) {
    const response = await request(`/instants/sounds/${file}`);
    blob = await response.blob();
    if (!response.ok || !blob.type.startsWith('audio/')) throw new Error("That sound couldn't be loaded from MyInstants.");
    audio.set(file, blob);
  }
  return blob;
}
