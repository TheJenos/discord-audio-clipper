// Stands in for Discord's voice gateway, so the bot's real code can run
// without logging in. Audio the bot sends is decoded back to PCM and kept per
// channel. Load this before anything from dist/.
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const Module = require('node:module');
const path = require('node:path');
const OpusScript = require('opusscript');

const connections = new Map();
const settings = { failMovesTo: new Set(), moves: [] };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class FakeConnection extends EventEmitter {
  constructor(channel) {
    super();
    this.channel = channel;
    this.joinConfig = { guildId: channel.guild.id, channelId: channel.id };
    this.state = { status: 'signalling' };
    this.decoder = new OpusScript(48000, 2);
    this.receiver = { speaking: new EventEmitter(), subscribe: () => (this.lastReceiveStream = new PassThrough()) };
  }
  setStatus(status) {
    if (this.state.status === 'destroyed') return;
    const old = this.state;
    this.state = { ...old, status };
    this.emit('stateChange', old, this.state);
    this.emit(status, old, this.state);
  }
  async arrive(channel) {
    await sleep(60);
    if (this.state.status === 'destroyed' || settings.failMovesTo.has(channel.id)) return;
    this.channel = channel;
    settings.moves.push(channel.id);
    channel.guild.members.me.voice = { channelId: channel.id, channel };
    this.setStatus('connecting');
    await sleep(60);
    this.setStatus('ready');
  }
  rejoin({ channelId }) {
    if (this.state.status === 'destroyed') return false;
    this.joinConfig.channelId = channelId;
    void this.arrive(this.channel.guild.channels.cache.get(channelId));
    return true;
  }
  destroy() {
    connections.delete(this.joinConfig.guildId);
    this.channel.guild.members.me.voice = { channelId: null, channel: null };
    this.setStatus('destroyed');
    this.state.subscription?.unsubscribe();
    this.decoder.delete();
    this.decoder = null;
  }
  subscribe(player) {
    const subscription = player.subscribe(this);
    this.state = { ...this.state, subscription };
    return subscription;
  }
  onSubscriptionRemoved() {}
  setSpeaking() {}
  prepareAudioPacket(packet) { this.packet = packet; }
  dispatchAudio() {
    if (!this.packet) return false;
    if (this.packet.length > 3 && this.decoder) this.channel.heard.push(Buffer.from(this.decoder.decode(this.packet)));
    this.packet = undefined;
    return true;
  }
}

const load = Module._load;
Module._load = function (request, parent, ...rest) {
  const real = load.call(this, request, parent, ...rest);
  if (request !== '@discordjs/voice' || !parent?.filename.includes(`${path.sep}dist${path.sep}`)) return real;
  return {
    ...real,
    getVoiceConnection: (guildId) => connections.get(guildId),
    joinVoiceChannel: ({ guildId, channelId }) => {
      if (connections.has(guildId)) return connections.get(guildId);
      const channel = guilds.get(guildId).channels.cache.get(channelId);
      const connection = new FakeConnection(channel);
      connections.set(guildId, connection);
      void connection.arrive(channel);
      return connection;
    },
  };
};

const guilds = new Map();
function makeGuild(id, channelNames) {
  const { Collection } = require('discord.js');
  const roles = new Collection();
  const guild = {
    id, channels: { cache: new Map() },
    memberRoles: new Map(), // user ID -> role IDs
    roles: {
      cache: roles,
      create: async ({ name, permissions }) => {
        await sleep(20);
        const role = { id: `${id}${roles.size}9`, name, permissions };
        roles.set(role.id, role);
        return role;
      },
    },
    members: {
      me: { voice: { channelId: null, channel: null } },
      fetch: async ({ user }) => {
        if (!guild.memberRoles.has(user)) throw Object.assign(new Error('Unknown Member'), { code: 10007 });
        return {
          displayName: `Nick ${user}`, user: { username: `user${user}` }, roles: {
            cache: new Set(guild.memberRoles.get(user)),
            add: async (role) => { guild.memberRoles.get(user).push(role.id); },
          },
        };
      },
    },
  };
  for (const [index, name] of channelNames.entries()) {
    const channel = {
      id: `${id}${index}`, name, guild, joinable: true, heard: [], humans: 1,
      isVoiceBased: () => true, hidden: false,
      permissionsFor() { return { has: () => !this.hidden }; },
      get members() { return Array.from({ length: this.humans }, () => ({ user: { bot: false } })); },
    };
    guild.channels.cache.set(channel.id, channel);
    guild[name] = channel;
  }
  guilds.set(id, guild);
  return guild;
}

module.exports = { connections, settings, sleep, makeGuild, guilds };
