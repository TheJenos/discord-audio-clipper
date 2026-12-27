import { element, simplify } from './dom';

type Emoji = [emoji: string, name: string, words: string];
type Group = [name: string, emojis: Emoji[]];

const picker = element('picker');
const search = element<HTMLInputElement>('emoji-search');
const list = element('emoji-list');

let groups: Promise<Group[]> | undefined;

/** Matches for every word typed, whole words before parts of words and names before other words. */
function findEmoji(groups: Group[], typed: string): Emoji[] {
  const wanted = simplify(typed).split(/\s+/);
  const score = (text: string, word: string) =>
    text.split(/\W+/).includes(word) ? 0 : ` ${text}`.includes(` ${word}`) ? 2 : text.includes(word) ? 4 : Infinity;
  return groups
    .flatMap(([, emojis]) => emojis)
    .map((entry) => {
      const [emoji, name, words] = entry;
      if (emoji === typed.trim()) return { entry, rank: -1 };
      const ranks = wanted.map((word) => Math.min(score(name, word), score(words, word) + 1));
      return { entry, rank: Math.max(...ranks) };
    })
    .filter(({ rank }) => rank < Infinity)
    .sort((a, b) => a.rank - b.rank)
    .map(({ entry }) => entry);
}

async function render(): Promise<void> {
  let loaded: Group[];
  try {
    groups ??= fetch('/emoji.json').then((response) => {
      if (!response.ok) throw new Error(`${response.status}`);
      return response.json() as Promise<Group[]>;
    });
    loaded = await groups;
  } catch {
    groups = undefined;
    list.textContent = "Couldn't load the emoji. Close this and try again.";
    return;
  }

  const shown: Group[] = search.value.trim() ? [['results', findEmoji(loaded, search.value)]] : loaded;
  const sections = shown.flatMap(([name, emojis]) => {
    if (emojis.length === 0) return [];

    const heading = document.createElement('h3');
    heading.textContent = name;
    const grid = document.createElement('div');
    grid.append(
      ...emojis.map(([emoji, label]) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = emoji;
        button.title = label;
        button.setAttribute('aria-label', label);
        button.dataset.emoji = emoji;
        return button;
      })
    );
    return [heading, grid];
  });
  list.replaceChildren(...sections);
  if (sections.length === 0) list.textContent = 'No emoji match that.';
  list.scrollTop = 0;
}

export function openPicker(): void {
  picker.hidden = false;
  search.value = '';
  search.focus();
  void render();
}

export function closePicker(): void {
  picker.hidden = true;
}

export function setUpPicker(onPick: (emoji: string | null) => void): void {
  search.addEventListener('input', () => void render());
  search.addEventListener('keydown', (event) => {
    // Enter would otherwise submit the form around the picker.
    if (event.key !== 'Enter') return;
    event.preventDefault();
    const first = list.querySelector<HTMLElement>('[data-emoji]');
    if (search.value.trim() && first) onPick(first.dataset.emoji ?? null);
  });
  list.addEventListener('click', (event) => {
    const button = (event.target as HTMLElement).closest<HTMLElement>('[data-emoji]');
    if (button) onPick(button.dataset.emoji ?? null);
  });
  element('emoji-clear').addEventListener('click', () => onPick(null));
}
