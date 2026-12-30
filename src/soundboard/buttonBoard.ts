import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import type { ButtonInteraction } from 'discord.js';
import type { Database } from 'firebase-admin/database';
import { PlaybackError } from '../voice/channelVisits';
import { getSoundboardDatabase } from './firebase';
import { explainFailure, playSound } from './playSound';

// The soundboard as a message with a button per sound, for people who don't
// want to open the Activity. Nothing about a message is stored: its buttons say
// which sound and page they are, so old messages keep working after a restart.

const PER_ROW = 5;
// Discord allows 5 rows. With more sounds than fit, the last is for turning pages.
const MAX_ON_ONE_PAGE = 25;
const PER_PAGE = 20;
const MAX_LABEL_LENGTH = 80;
const PREFIX = 'soundboard';

interface Clip {
  id: string;
  name: string;
  emoji?: string;
  order?: number;
}

type Row = ActionRowBuilder<ButtonBuilder>;

/** In the same order as in the Activity. */
async function listClips(database: Database, guildId: string): Promise<Clip[]> {
  const clips = ((await database.ref(`clips/${guildId}`).get()).val() ?? {}) as Record<string, Omit<Clip, 'id'>>;
  return Object.entries(clips)
    .map(([id, clip]) => ({ ...clip, id }))
    .sort(
      (a, b) =>
        (a.order ?? Number.MAX_VALUE) - (b.order ?? Number.MAX_VALUE) ||
        a.name.localeCompare(b.name, undefined, { numeric: true })
    );
}

function makeLabel({ name, emoji }: Clip): string {
  // The emoji is part of the text, because Discord refuses the whole message
  // over a button emoji it doesn't know.
  const label = `${emoji ?? '🔊'} ${name}`;
  if (label.length <= MAX_LABEL_LENGTH) return label;
  let short = '';
  for (const char of label) {
    if (short.length + char.length >= MAX_LABEL_LENGTH) break;
    short += char;
  }
  return `${short}…`;
}

function makePageRow(page: number, pages: number): Row {
  const turn = (label: string, to: number) =>
    new ButtonBuilder()
      .setCustomId(`${PREFIX}:page:${to}`)
      .setLabel(label)
      .setStyle(ButtonStyle.Primary)
      .setDisabled(to < 0 || to >= pages);
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    turn('◀ Previous', page - 1),
    new ButtonBuilder()
      .setCustomId(`${PREFIX}:where`)
      .setLabel(`Page ${page + 1} of ${pages}`)
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(true),
    turn('Next ▶', page + 1)
  );
}

function makeMessage(clips: Clip[], wantedPage: number): { content: string; components: Row[] } {
  if (clips.length === 0) return { content: 'The soundboard has no sounds yet. Add some with `/soundboard`.', components: [] };

  const perPage = clips.length <= MAX_ON_ONE_PAGE ? MAX_ON_ONE_PAGE : PER_PAGE;
  const pages = Math.ceil(clips.length / perPage);
  // There may be fewer pages than when the button was made.
  const page = Math.min(wantedPage, pages - 1);
  const buttons = clips.slice(page * perPage, (page + 1) * perPage).map((clip) =>
    new ButtonBuilder()
      .setCustomId(`${PREFIX}:play:${page}:${clip.id}`)
      .setLabel(makeLabel(clip))
      .setStyle(ButtonStyle.Secondary)
  );
  const components: Row[] = [];
  for (let i = 0; i < buttons.length; i += PER_ROW) {
    components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(buttons.slice(i, i + PER_ROW)));
  }
  if (pages > 1) components.push(makePageRow(page, pages));
  return { content: '**Soundboard** · Join a voice channel and press a sound to play it there.', components };
}

/** The message for a server, or null if it has no sounds. */
export async function makeButtonBoard(
  database: Database,
  guildId: string
): Promise<{ content: string; components: Row[] } | null> {
  const clips = await listClips(database, guildId);
  return clips.length > 0 ? makeMessage(clips, 0) : null;
}

export const isButtonBoardPress = (customId: string) => customId.startsWith(`${PREFIX}:`);

/** Handles a press on any of the message's buttons. */
export async function handleButtonBoardPress(interaction: ButtonInteraction): Promise<void> {
  const database = getSoundboardDatabase();
  if (!database || !interaction.inCachedGuild()) {
    await interaction.reply({ content: "The soundboard isn't available here right now.", ephemeral: true });
    return;
  }

  const [, action, page, clipId] = interaction.customId.split(':');
  // Discord wants an answer within 3 seconds. The sound doesn't wait for it to get there.
  const answered = interaction.deferUpdate();
  answered.catch(() => {});

  let problem: string | null = null;
  if (action === 'play') {
    try {
      await play(database, interaction, clipId);
    } catch (err) {
      problem = explainFailure(err, interaction.guildId);
    }
  }

  await answered;
  if (problem) await interaction.followUp({ content: problem, ephemeral: true });
  await refresh(database, interaction, Number(page));
}

async function play(database: Database, interaction: ButtonInteraction<'cached'>, clipId: string): Promise<void> {
  const { member, guildId } = interaction;
  const channel = member.voice.channel;
  if (!channel) throw new PlaybackError('Join a voice channel first, then press it again.');
  if (!(await database.ref(`clips/${guildId}/${clipId}/addedAt`).get()).exists()) {
    throw new PlaybackError('That sound was deleted from the soundboard.');
  }
  await playSound(database, channel, { clipId }, async () => member);
}

/** Shows a page as it is now, if that isn't what the message has already. */
async function refresh(database: Database, interaction: ButtonInteraction<'cached'>, page: number): Promise<void> {
  const next = makeMessage(await listClips(database, interaction.guildId), page);
  const describe = (rows: { components: unknown[] }[]) =>
    JSON.stringify(
      rows.map((row) =>
        row.components.map((component) => {
          const { custom_id: id, label } = (component as ButtonBuilder).toJSON() as { custom_id?: string; label?: string };
          return [id, label];
        })
      )
    );
  if (describe(next.components) === describe(interaction.message.components as unknown as { components: unknown[] }[])) return;
  await interaction.editReply(next);
}
