import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } from 'discord.js';
import type { ButtonInteraction } from 'discord.js';
import type { Database } from 'firebase-admin/database';
import { PlaybackError } from '../voice/channelVisits';
import { getSoundboardDatabase } from './firebase';
import { explainFailure, playSound } from './playSound';

// The soundboard as a message with a button per sound, for people who don't
// want to open the Activity. Only whoever asked for it sees it, so it has their
// favourites first. Nothing about a message is stored: its buttons say which
// sound and page they are, so it keeps working after a restart.

const PER_ROW = 5;
// Discord allows 5 rows, and the last is for turning pages and closing.
const PER_PAGE = 20;
const MAX_LABEL_LENGTH = 80;
const PREFIX = 'soundboard';

interface Clip {
  id: string;
  name: string;
  emoji?: string;
  order?: number;
  isFavourite: boolean;
}

type Row = ActionRowBuilder<ButtonBuilder>;

/** In the same order as in the Activity: this person's favourites, then the rest. */
async function listClips(database: Database, guildId: string, userId: string | null): Promise<Clip[]> {
  const [clips, favourites] = await Promise.all([
    database.ref(`clips/${guildId}`).get(),
    userId ? database.ref(`favourites/${userId}/${guildId}`).get() : null,
  ]);
  return Object.entries((clips.val() ?? {}) as Record<string, Omit<Clip, 'id' | 'isFavourite'>>)
    .map(([id, clip]) => ({ ...clip, id, isFavourite: favourites?.child(id).val() === true }))
    .sort(
      (a, b) =>
        Number(b.isFavourite) - Number(a.isFavourite) ||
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

function makeControls(page: number, pages: number): Row {
  const turn = (label: string, to: number) =>
    new ButtonBuilder()
      .setCustomId(`${PREFIX}:page:${to}`)
      .setLabel(label)
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(to < 0 || to >= pages);
  const close = new ButtonBuilder().setCustomId(`${PREFIX}:close`).setLabel('Close').setStyle(ButtonStyle.Danger);
  if (pages === 1) return new ActionRowBuilder<ButtonBuilder>().addComponents(close);
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    turn('◀ Previous', page - 1),
    new ButtonBuilder()
      .setCustomId(`${PREFIX}:where`)
      .setLabel(`Page ${page + 1} of ${pages}`)
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(true),
    turn('Next ▶', page + 1),
    close
  );
}

function makeMessage(clips: Clip[], wantedPage: number): { content: string; components: Row[] } {
  if (clips.length === 0) return { content: 'The soundboard has no sounds yet. Add some with `/soundboard`.', components: [] };

  const pages = Math.ceil(clips.length / PER_PAGE);
  // There may be fewer pages than when the button was made.
  const page = Math.min(wantedPage, pages - 1);
  const buttons = clips.slice(page * PER_PAGE, (page + 1) * PER_PAGE).map((clip) =>
    new ButtonBuilder()
      .setCustomId(`${PREFIX}:play:${page}:${clip.id}`)
      .setLabel(makeLabel(clip))
      .setStyle(clip.isFavourite ? ButtonStyle.Primary : ButtonStyle.Secondary)
  );
  const components: Row[] = [];
  for (let i = 0; i < buttons.length; i += PER_ROW) {
    components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(buttons.slice(i, i + PER_ROW)));
  }
  components.push(makeControls(page, pages));
  return { content: '**Soundboard** · Join a voice channel and press a sound to play it there.', components };
}

/** The message for someone in a server. */
export async function makeButtonBoard(
  database: Database,
  guildId: string,
  userId: string
): Promise<{ content: string; components: Row[] }> {
  return makeMessage(await listClips(database, guildId, userId), 0);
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

  if (action === 'close') {
    await answered;
    await interaction.deleteReply();
    return;
  }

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
  // Messages used to be for everyone. Those left over don't get one person's favourites.
  const isPrivate = interaction.message.flags.has(MessageFlags.Ephemeral);
  const clips = await listClips(database, interaction.guildId, isPrivate ? interaction.user.id : null);
  const next = makeMessage(clips, page);
  const describe = (rows: { components: unknown[] }[]) =>
    JSON.stringify(
      rows.map((row) =>
        row.components.map((component) => {
          const { custom_id: id, label, style } = (component as ButtonBuilder).toJSON() as { custom_id?: string; label?: string; style: number };
          return [id, label, style];
        })
      )
    );
  if (describe(next.components) === describe(interaction.message.components as unknown as { components: unknown[] }[])) return;
  await interaction.editReply(next);
}
