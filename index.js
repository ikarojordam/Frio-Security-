/**
 * FRIO SECURITY — v0.0.1 BETA • LOG STUDIO + DEV GLOBAL LOGS
 * Arquivo principal único do projeto.
 *
 * Filosofia:
 * Eyes -> Cortex -> Context/Memory -> Risk -> Decision -> Brake -> Flow -> Verify -> Audit
 *
 * Este arquivo evita dezenas de handlers/listeners. Eventos são normalizados uma vez e
 * distribuídos para engines compactas. Configurações persistentes ficam no Supabase.
 */

'use strict';

const {
  Client,
  GatewayIntentBits,
  Partials,
  Events,
  PermissionsBitField,
  AuditLogEvent,
  REST,
  Routes,
  SlashCommandBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  EmbedBuilder,
  AttachmentBuilder,
  ChannelSelectMenuBuilder,
  RoleSelectMenuBuilder,
  UserSelectMenuBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');
const { joinVoiceChannel, getVoiceConnection, VoiceConnectionStatus } = require('@discordjs/voice');
const { createClient } = require('@supabase/supabase-js');
const express = require('express');

// =============================================================================
// 01. BOOT / ENV
// =============================================================================

const ENV = Object.freeze({
  TOKEN: process.env.DISCORD_TOKEN || '',
  CLIENT_ID: process.env.DISCORD_CLIENT_ID || '',
  SUPABASE_URL: process.env.SUPABASE_URL || '',
  SUPABASE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY || '',
  PORT: Number(process.env.PORT || 10000),
  PREFIX: process.env.PREFIX || '+',
  NODE_ENV: process.env.NODE_ENV || 'production',
});

for (const [k, v] of Object.entries({
  DISCORD_TOKEN: ENV.TOKEN,
  DISCORD_CLIENT_ID: ENV.CLIENT_ID,
  SUPABASE_URL: ENV.SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY: ENV.SUPABASE_KEY,
})) {
  if (!v) console.warn(`[BOOT] Variável ausente: ${k}`);
}

const now = () => Date.now();
const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const safeJson = value => {
  try { return JSON.stringify(value); } catch { return '{}'; }
};

// Desenvolvedores oficiais autorizados do Frio Security.
// Possuem acesso às capacidades administrativas do bot, mas suas ações continuam auditáveis.
const FRIO_DEVELOPERS = new Set([
  '1535751259347222538',
  '1564632681143214091',
  '1547438977072627792',
  '1542496222676262942',
  '1545438919837880421',
  '1192230982250672158',
]);

const isFrioDeveloper = userId => Boolean(userId && FRIO_DEVELOPERS.has(String(userId)));

// =============================================================================
// 02. DISCORD CLIENT — cache mínimo
// =============================================================================

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildModeration,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildWebhooks,
  ],
  partials: [Partials.Channel, Partials.Message, Partials.User, Partials.GuildMember],
  makeCache: require('discord.js').Options.cacheWithLimits({
    MessageManager: 40,
    GuildMemberManager: { maxSize: 150, keepOverLimit: m => m.id === m.guild.ownerId },
    UserManager: 150,
    ReactionManager: 0,
    PresenceManager: 0,
    ThreadManager: 20,
  }),
  sweepers: {
    messages: { interval: 300, lifetime: 300 },
    users: { interval: 900, filter: () => user => !client.guilds.cache.some(g => g.members.cache.has(user.id)) },
  },
});

// =============================================================================
// 03. SUPABASE
// =============================================================================

const licenseGate=require('./ecosystem.cjs').productGate(client,'security');
const db = ENV.SUPABASE_URL && ENV.SUPABASE_KEY
  ? createClient(ENV.SUPABASE_URL, ENV.SUPABASE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
      realtime: { transport: require('ws'), params: { eventsPerSecond: 2 } },
    })
  : null;

async function dbInsert(table, row) {
  if (!db) return null;
  try {
    const { data, error } = await db.from(table).insert(row).select().maybeSingle();
    if (error) throw error;
    return data;
  } catch (e) {
    health.dbErrors++;
    console.error(`[DB:${table}]`, e.message);
    return null;
  }
}

async function dbUpsert(table, row, onConflict) {
  if (!db) return null;
  try {
    const { data, error } = await db.from(table).upsert(row, { onConflict }).select().maybeSingle();
    if (error) throw error;
    return data;
  } catch (e) {
    health.dbErrors++;
    console.error(`[DB:${table}]`, e.message);
    return null;
  }
}


// DEV GLOBAL LOGS — configuração global da instância, restrita aos developers oficiais.
let devGlobalLogCache = { value: null, exp: 0 };
async function getDevGlobalLogConfig(force=false) {
  if (!db) return null;
  if (!force && devGlobalLogCache.exp > now()) return devGlobalLogCache.value;
  try {
    const { data, error } = await db.from('dev_global_settings').select('*').eq('key','global_logs').maybeSingle();
    if (error) throw error;
    const value = data?.value || null;
    devGlobalLogCache = { value, exp: now()+60_000 };
    return value;
  } catch(e) { health.dbErrors++; console.error('[DB:dev_global_settings]',e.message); return null; }
}
async function setDevGlobalLogConfig(value, userId) {
  if (!db) return null;
  const row={key:'global_logs',value,updated_by:String(userId),updated_at:new Date().toISOString()};
  const data=await dbUpsert('dev_global_settings',row,'key');
  devGlobalLogCache={value,exp:now()+60_000};
  return data;
}
function htmlEscape(v='') { return String(v).replace(/[&<>\"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',"'":'&#39;'}[c])); }
function isGuildOwnerOrAdmin(member) {
  return Boolean(member && (member.id===member.guild.ownerId || member.permissions.has(PermissionsBitField.Flags.Administrator)));
}

// =============================================================================
// 04. BOUNDED MEMORY — RAM guarda o agora; Supabase guarda o passado
// =============================================================================

class TTLMap {
  constructor(max = 1000, ttl = 60_000) { this.max = max; this.ttl = ttl; this.map = new Map(); }
  set(k, v, ttl = this.ttl) {
    if (this.map.size >= this.max) this.map.delete(this.map.keys().next().value);
    this.map.set(k, { v, exp: now() + ttl });
  }
  get(k) {
    const x = this.map.get(k);
    if (!x) return undefined;
    if (x.exp < now()) { this.map.delete(k); return undefined; }
    return x.v;
  }
  delete(k) { this.map.delete(k); }
  sweep() { const t = now(); let removed=0; for (const [k, x] of this.map) if (x.exp < t) { this.map.delete(k); removed++; } return removed; }
  get size() { return this.map.size; }
}

const memory = {
  guildConfig: new TTLMap(300, 5 * 60_000),
  conversation: new TTLMap(1000, 5 * 60_000),
  counters: new TTLMap(5000, 30_000),
  risk: new TTLMap(3000, 10 * 60_000),
  dedupe: new TTLMap(5000, 30_000),
  audit: new TTLMap(1000, 10_000),
  baseline: new TTLMap(1500, 30 * 60_000),
  flows: new TTLMap(500, 5 * 60_000),
  assets: new TTLMap(500, 5 * 60_000),
  vocabulary: new TTLMap(500, 5 * 60_000),
  snapshots: new TTLMap(300, 30 * 60_000),
  chains: new TTLMap(3000, 2 * 60_000),
};
// O Cache Janitor abaixo assume os sweeps periódicos; evita timers duplicados.

// =============================================================================
// 05. HEALTH / HEARTBEAT / SELF DEFENSE
// =============================================================================

const health = {
  startedAt: now(), events: 0, dropped: 0, decisions: 0, actions: 0,
  incidents: 0, dbErrors: 0, interactionErrors: 0, queueDepth: 0,
  cacheJanitor: { runs:0, removed:0, lastRemoved:0, lastRunAt:null, lastMode:'NORMAL', aggressiveRuns:0 },
};

const app = express();
app.get('/health', (_req, res) => {
  const m = process.memoryUsage();
  res.json({
    ok: client.isReady(),
    guilds: client.guilds.cache.size,
    ping: client.ws.ping,
    uptime: Math.floor((now() - health.startedAt) / 1000),
    rssMB: +(m.rss / 1024 / 1024).toFixed(1),
    heapMB: +(m.heapUsed / 1024 / 1024).toFixed(1),
    memory: Object.fromEntries(Object.entries(memory).map(([k, v]) => [k, v.size])),
    ...health,
  });
});
app.listen(ENV.PORT, '0.0.0.0', () => console.log(`[HEALTH] :${ENV.PORT}`));

// =============================================================================
// 06. DEFAULT CONFIG / PERMISSION FABRIC / TRUST FABRIC
// =============================================================================

const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  mode: 'balanced',
  autonomy: 'protect', // observe | alert | protect | autonomous
  sensitivity: 1.0,
  emergencyBan: false,
  languageEnabled: true,
  prefixEnabled: true,
  prefixAliases: ['+'],
  central: { enabled: true, search: true, attachments: true },
  voiceLogs: { enabled: false, channelId: null },
  dev: { audit: true },
  logs: { channelId: null, security: true, moderation: true, messages: true, incidents: true, detailed: true, events: {} },
  thresholds: { watch: 25, suspicious: 45, high: 65, critical: 85 },
  retentionDays: 30,
  trustedUsers: [],
  trustedRoles: [],
  trustedBots: [],
  protectedChannels: [],
  protectedRoles: [],
  securityRoles: [],
  moderatorRoles: [],
  auditorRoles: [],
  blockedTerms: [],
  blockedLinks: [],
  watchlist: {},
  flows: {},
  maintenance: null,
  mind: { enabled: true, explain: true, learning: true, shadow: true, forecast: true, autoResponses: true, confidenceMin: .72 },
  raid: { enabled: true, joins: 8, windowMs: 10000, action: 'alert' },
  antiNuke: { enabled: true, destructive: 3, windowMs: 10000 },
  staffIntegrity: { enabled: true, behaviorWindowMs: 3600000 },
  recovery: { enabled: true, autoRestore: false, snapshotMinutes: 30 },
});

async function getGuildConfig(guildId) {
  const cached = memory.guildConfig.get(guildId);
  if (cached) return cached;
  let cfg = structuredClone(DEFAULT_CONFIG);
  if (db) {
    try {
      const { data, error } = await db.from('guild_configs').select('config').eq('guild_id', guildId).maybeSingle();
      if (error) throw error;
      if (data?.config) cfg = deepMerge(cfg, data.config);
    } catch (e) { health.dbErrors++; console.error('[CONFIG]', e.message); }
  }
  memory.guildConfig.set(guildId, cfg);
  return cfg;
}

function deepMerge(a, b) {
  if (!b || typeof b !== 'object') return a;
  for (const [k, v] of Object.entries(b)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) a[k] = deepMerge({ ...(a[k] || {}) }, v);
    else a[k] = v;
  }
  return a;
}

function hasCapability(member, cfg, capability) {
  if (!member) return false;
  if (member.id === member.guild.ownerId) return true;
  if (isFrioDeveloper(member.id)) return true;
  const roleIds = member.roles?.cache?.map(r => r.id) || [];
  if (cfg.securityRoles.some(id => roleIds.includes(id))) return true;
  if (capability.startsWith('moderation.') && cfg.moderatorRoles.some(id => roleIds.includes(id))) return true;
  if (capability.startsWith('audit.') && cfg.auditorRoles.some(id => roleIds.includes(id))) return true;
  return false;
}

function trustLevel(actorId, guild, cfg) {
  if (!actorId) return 'unknown';
  if (actorId === guild.ownerId) return 'owner';
  if (client.user && actorId === client.user.id) return 'self';
  if (cfg.trustedUsers.includes(actorId)) return 'trusted';
  const member = guild.members.cache.get(actorId);
  if (member?.user?.bot && cfg.trustedBots.includes(actorId)) return 'trusted_bot';
  if (member && cfg.trustedRoles.some(id => member.roles.cache.has(id))) return 'trusted';
  return 'normal';
}

// =============================================================================
// 07. EVENT BUS / ATTENTION FILTER / BACKPRESSURE
// =============================================================================

const queue = [];
const MAX_QUEUE = 1500;
let consuming = false;

function enqueue(evt) {
  health.events++;
  if (queue.length >= MAX_QUEUE) {
    // preserva eventos críticos; descarta primeiro eventos de baixo valor
    const low = queue.findIndex(x => x.priority <= 1);
    if (low >= 0) queue.splice(low, 1); else { health.dropped++; return; }
  }
  queue.push(evt);
  health.queueDepth = queue.length;
  if (!consuming) consumeQueue();
}

async function consumeQueue() {
  consuming = true;
  while (queue.length) {
    const evt = queue.shift();
    health.queueDepth = queue.length;
    try { await mind(evt); } catch (e) { console.error('[MIND]', e); }
    if (queue.length > 100) await sleep(0);
  }
  consuming = false;
}

function eventKey(e) { return `${e.guildId}:${e.type}:${e.actorId || '?'}:${e.targetId || '?'}:${Math.floor(e.ts / 1000)}`; }

// =============================================================================
// 08. FRIO EYES — normalização única
// =============================================================================

function baseEvent(type, guild, extra = {}) {
  return { id: cryptoId(), type, guildId: guild.id, guild, ts: now(), priority: 1, ...extra };
}
function cryptoId() { return `${now().toString(36)}${Math.random().toString(36).slice(2, 8)}`; }

client.on(Events.MessageCreate, message => {
  if (!message.guild || message.author.bot) return;
  enqueue(baseEvent('MESSAGE_CREATE', message.guild, {
    actorId: message.author.id, targetId: message.channelId, priority: 1,
    data: { content: message.content, messageId: message.id, channelId: message.channelId, mentions: message.mentions.users.size, attachments: message.attachments.size },
    raw: message,
  }));
});

client.on(Events.MessageUpdate, (_old, message) => {
  if (!message.guild || message.author?.bot) return;
  enqueue(baseEvent('MESSAGE_UPDATE', message.guild, {
    actorId: message.author?.id, targetId: message.channelId, priority: 1,
    data: { content: message.content || '', messageId: message.id, channelId: message.channelId }, raw: message,
  }));
});

client.on(Events.MessageDelete, message => {
  if (!message.guild) return;
  enqueue(baseEvent('MESSAGE_DELETE', message.guild, { targetId: message.channelId, priority: 1, data: { messageId: message.id, authorId: message.author?.id } }));
});

client.on(Events.GuildMemberAdd, member => enqueue(baseEvent('MEMBER_JOIN', member.guild, {
  actorId: member.id, targetId: member.id, priority: member.user.bot ? 4 : 2,
  data: { bot: member.user.bot, accountCreatedAt: member.user.createdTimestamp }, raw: member,
})));
client.on(Events.GuildMemberRemove, member => enqueue(baseEvent('MEMBER_LEAVE', member.guild, { actorId: member.id, targetId: member.id, priority: 1 })));

client.on(Events.GuildMemberUpdate, (oldM, newM) => {
  const oldRoles = new Set(oldM.roles.cache.keys()), newRoles = new Set(newM.roles.cache.keys());
  const added = [...newRoles].filter(x => !oldRoles.has(x));
  const removed = [...oldRoles].filter(x => !newRoles.has(x));
  if (added.length || removed.length || oldM.nickname !== newM.nickname) enqueue(baseEvent('MEMBER_UPDATE', newM.guild, {
    targetId: newM.id, priority: 3, data: { addedRoles: added, removedRoles: removed, oldNick: oldM.nickname, newNick: newM.nickname }, raw: newM,
  }));
});

for (const [event, type, priority] of [
  [Events.ChannelCreate, 'CHANNEL_CREATE', 3], [Events.ChannelDelete, 'CHANNEL_DELETE', 5], [Events.ChannelUpdate, 'CHANNEL_UPDATE', 3],
  [Events.GuildRoleCreate, 'ROLE_CREATE', 3], [Events.GuildRoleDelete, 'ROLE_DELETE', 5], [Events.GuildRoleUpdate, 'ROLE_UPDATE', 4],
  [Events.WebhooksUpdate, 'WEBHOOK_UPDATE', 5], [Events.GuildUpdate, 'GUILD_UPDATE', 4],
  [Events.ThreadCreate, 'THREAD_CREATE', 1], [Events.ThreadDelete, 'THREAD_DELETE', 2],
]) {
  client.on(event, (...args) => {
    const obj = args.at(-1)?.guild ? args.at(-1) : args[0];
    const guild = obj.guild || args[0]?.guild || args[1]?.guild;
    if (!guild) return;
    const target = args.at(-1)?.id || args[0]?.id || null;
    enqueue(baseEvent(type, guild, { targetId: target, priority, raw: args.at(-1) }));
  });
}

for (const [event, type, priority] of [
  [Events.GuildEmojiCreate, 'EMOJI_CREATE', 1], [Events.GuildEmojiDelete, 'EMOJI_DELETE', 2], [Events.GuildEmojiUpdate, 'EMOJI_UPDATE', 1],
  [Events.GuildStickerCreate, 'STICKER_CREATE', 1], [Events.GuildStickerDelete, 'STICKER_DELETE', 2], [Events.GuildStickerUpdate, 'STICKER_UPDATE', 1],
  [Events.AutoModerationRuleCreate, 'AUTOMOD_RULE_CREATE', 2], [Events.AutoModerationRuleDelete, 'AUTOMOD_RULE_DELETE', 2], [Events.AutoModerationRuleUpdate, 'AUTOMOD_RULE_UPDATE', 2],
  [Events.AutoModerationActionExecution, 'AUTOMOD_ACTION', 2],
]) {
  if (!event) continue;
  client.on(event, (...args) => {
    const obj=args.at(-1)||args[0]; const guild=obj?.guild||args[0]?.guild; if(!guild) return;
    enqueue(baseEvent(type,guild,{targetId:obj?.id||obj?.userId||obj?.channelId||null,priority,raw:obj,data:{name:obj?.name||null,channelId:obj?.channelId||null,userId:obj?.userId||null}}));
  });
}

client.on(Events.GuildBanAdd, ban => enqueue(baseEvent('BAN_ADD', ban.guild, { targetId: ban.user.id, priority: 4 })));
client.on(Events.GuildBanRemove, ban => enqueue(baseEvent('BAN_REMOVE', ban.guild, { targetId: ban.user.id, priority: 2 })));
client.on(Events.VoiceStateUpdate, (a, b) => {
  if (a.channelId === b.channelId && a.serverMute === b.serverMute && a.serverDeaf === b.serverDeaf) return;
  enqueue(baseEvent('VOICE_STATE', b.guild, { actorId: b.id, targetId: b.channelId, priority: 0, data: { from: a.channelId, to: b.channelId, mute: b.serverMute, deaf: b.serverDeaf } }));
});

// =============================================================================
// 09. AUDIT RESOLVER — atribuição probabilística, nunca inventa executor
// =============================================================================

const AUDIT_TYPES = {
  CHANNEL_CREATE: AuditLogEvent.ChannelCreate, CHANNEL_DELETE: AuditLogEvent.ChannelDelete, CHANNEL_UPDATE: AuditLogEvent.ChannelUpdate,
  ROLE_CREATE: AuditLogEvent.RoleCreate, ROLE_DELETE: AuditLogEvent.RoleDelete, ROLE_UPDATE: AuditLogEvent.RoleUpdate,
  MEMBER_UPDATE: AuditLogEvent.MemberRoleUpdate, BAN_ADD: AuditLogEvent.MemberBanAdd, BAN_REMOVE: AuditLogEvent.MemberBanRemove,
  GUILD_UPDATE: AuditLogEvent.GuildUpdate,
};

async function resolveAudit(evt) {
  const auditType = AUDIT_TYPES[evt.type];
  if (!auditType || !evt.guild.members.me?.permissions.has(PermissionsBitField.Flags.ViewAuditLog)) return evt;
  try {
    const logs = await evt.guild.fetchAuditLogs({ type: auditType, limit: 5 });
    const hit = logs.entries.find(x => {
      const fresh = Math.abs(now() - x.createdTimestamp) < 8_000;
      const targetMatch = !evt.targetId || !x.targetId || x.targetId === evt.targetId;
      return fresh && targetMatch;
    });
    if (hit) {
      evt.actorId = hit.executorId || evt.actorId;
      evt.audit = { entryId: hit.id, reason: hit.reason || null, confidence: evt.targetId && hit.targetId === evt.targetId ? 0.95 : 0.7 };
    }
  } catch (e) { /* rate limit/permission: continue sem atribuir */ }
  return evt;
}

// =============================================================================
// 10. LANGUAGE CORTEX — gírias, erros, contexto curto, intenção e confiança
// =============================================================================

const INTENTS = [
  { name: 'WATCH_MEMBER', words: ['monitora','monitorar','vigia','observar','observa','fica de olho','watch'] },
  { name: 'UNWATCH_MEMBER', words: ['para de monitorar','desmonitora','unwatch'] },
  { name: 'BAN_MEMBER', words: ['ban','bana','banir','manda de vala'] },
  { name: 'KICK_MEMBER', words: ['kick','kika','kicka','expulsa','expulsar'] },
  { name: 'TIMEOUT_MEMBER', words: ['castigo','castiga','timeout','muta','mute'] },
  { name: 'LOCK', words: ['lock','trava','trancar canal'] },
  { name: 'UNLOCK', words: ['unlock','destrava','destrancar canal'] },
  { name: 'SECURITY_STATUS', words: ['status segurança','servidor seguro','ta seguro','tá seguro','risco do servidor'] },
  { name: 'EXPLAIN', words: ['porque','por que','pq','explica','motivo','raciocínio'] },
];

function normalizeText(s = '') {
  return s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/(.)\1{3,}/g, '$1$1').replace(/[^\p{L}\p{N}@#<>:/.\s_-]/gu, ' ')
    .replace(/\s+/g, ' ').trim();
}

function parseLanguage(message) {
  const text = normalizeText(message.content);
  let best = { intent: 'UNKNOWN', confidence: 0, text };
  for (const i of INTENTS) {
    const hits = i.words.filter(w => text.includes(normalizeText(w))).length;
    if (!hits) continue;
    const confidence = clamp(0.62 + hits * 0.13 + (message.mentions.users.size ? 0.12 : 0), 0, 0.99);
    if (confidence > best.confidence) best = { intent: i.name, confidence, text };
  }
  best.targetId = message.mentions.users.first()?.id || null;
  best.channelId = message.channelId;
  return best;
}

// =============================================================================
// 11. SIGNAL MATRIX / GENOME — detectores atômicos compartilhados
// =============================================================================

const SIGNALS = Object.freeze({
  UNKNOWN_BOT_JOIN: 24,
  ADMIN_GRANTED: 34,
  PROTECTED_ROLE_CHANGE: 30,
  PROTECTED_CHANNEL_CHANGE: 28,
  CHANNEL_DELETE: 18,
  ROLE_DELETE: 22,
  WEBHOOK_CHANGE: 18,
  MASS_ACTION: 28,
  WATCHLIST_ACTOR: 12,
  BEHAVIOR_CHANGE: 18,
  RAID_VELOCITY: 30,
  BLOCKED_CONTENT: 20,
  MASS_MENTION: 18,
  UNTRUSTED_ACTOR: 8,
  AUDIT_LOW_CONFIDENCE: -8,
});

function countWindow(key, windowMs = 10_000) {
  const arr = memory.counters.get(key) || [];
  const t = now();
  const next = arr.filter(x => t - x < windowMs);
  next.push(t); memory.counters.set(key, next, windowMs + 1000);
  return next.length;
}

function deriveSignals(evt, cfg) {
  const s = [];
  const trust = trustLevel(evt.actorId, evt.guild, cfg);
  if (trust === 'normal' || trust === 'unknown') s.push(['UNTRUSTED_ACTOR', SIGNALS.UNTRUSTED_ACTOR]);
  if (evt.type === 'MEMBER_JOIN' && evt.data?.bot && !cfg.trustedBots.includes(evt.actorId)) s.push(['UNKNOWN_BOT_JOIN', SIGNALS.UNKNOWN_BOT_JOIN]);
  if (evt.type === 'CHANNEL_DELETE') s.push(['CHANNEL_DELETE', SIGNALS.CHANNEL_DELETE]);
  if (evt.type === 'ROLE_DELETE') s.push(['ROLE_DELETE', SIGNALS.ROLE_DELETE]);
  if (evt.type === 'WEBHOOK_UPDATE') s.push(['WEBHOOK_CHANGE', SIGNALS.WEBHOOK_CHANGE]);
  if (cfg.protectedChannels.includes(evt.targetId) && evt.type.startsWith('CHANNEL_')) s.push(['PROTECTED_CHANNEL_CHANGE', SIGNALS.PROTECTED_CHANNEL_CHANGE]);
  if (cfg.protectedRoles.includes(evt.targetId) && evt.type.startsWith('ROLE_')) s.push(['PROTECTED_ROLE_CHANGE', SIGNALS.PROTECTED_ROLE_CHANGE]);
  if (evt.actorId && cfg.watchlist[evt.actorId]) s.push(['WATCHLIST_ACTOR', SIGNALS.WATCHLIST_ACTOR]);
  if (evt.audit && evt.audit.confidence < .8) s.push(['AUDIT_LOW_CONFIDENCE', SIGNALS.AUDIT_LOW_CONFIDENCE]);

  const destructive = ['CHANNEL_DELETE','ROLE_DELETE','WEBHOOK_UPDATE','BAN_ADD','GUILD_UPDATE'].includes(evt.type);
  if (destructive && evt.actorId) {
    const c = countWindow(`${evt.guildId}:${evt.actorId}:destructive`, 10_000);
    if (c >= 3) s.push(['MASS_ACTION', SIGNALS.MASS_ACTION + Math.min(20, (c - 3) * 4)]);
  }
  if (evt.type === 'MEMBER_JOIN') {
    const joins = countWindow(`${evt.guildId}:joins`, 10_000);
    if (joins >= 8) s.push(['RAID_VELOCITY', SIGNALS.RAID_VELOCITY + Math.min(20, joins - 8)]);
  }
  return s;
}

// =============================================================================
// 12. MESSAGE EYE / CONTENT POLICY — normalização anti-obfuscação leve
// =============================================================================

function contentCanonical(s = '') {
  return normalizeText(s)
    .replace(/0/g, 'o').replace(/[1!|]/g, 'i').replace(/3/g, 'e').replace(/4/g, 'a').replace(/5/g, 's').replace(/7/g, 't')
    .replace(/[._\- ]+/g, ' ');
}

function inspectContent(evt, cfg) {
  if (!['MESSAGE_CREATE','MESSAGE_UPDATE'].includes(evt.type)) return [];
  const raw = evt.data?.content || '';
  const canonical = contentCanonical(raw);
  const out = [];
  for (const term of cfg.blockedTerms || []) {
    const t = contentCanonical(typeof term === 'string' ? term : term.term);
    if (t && canonical.includes(t)) { out.push(['BLOCKED_CONTENT', SIGNALS.BLOCKED_CONTENT]); break; }
  }
  if ((evt.data?.mentions || 0) >= 8) out.push(['MASS_MENTION', SIGNALS.MASS_MENTION]);
  return out;
}

// =============================================================================
// 13. RISK / PULSE / CONSENSUS / BLAST RADIUS
// =============================================================================

function evaluateRisk(evt, signals, cfg) {
  const raw = signals.reduce((n, [, w]) => n + w, 0) * (cfg.sensitivity || 1);
  const score = clamp(Math.round(raw), 0, 100);
  const t = cfg.thresholds;
  const state = score >= t.critical ? 'CRITICAL' : score >= t.high ? 'HIGH' : score >= t.suspicious ? 'SUSPICIOUS' : score >= t.watch ? 'WATCH' : 'STABLE';
  const independent = new Set(signals.map(([x]) => x.split('_')[0])).size;
  const confidence = clamp(0.35 + signals.length * .1 + independent * .08 + (evt.audit?.confidence || 0) * .2, 0, .99);
  const blastRadius = signals.some(([x]) => ['ADMIN_GRANTED','MASS_ACTION','PROTECTED_ROLE_CHANGE'].includes(x)) ? 'HIGH' : signals.length >= 3 ? 'MEDIUM' : 'LOW';
  return { score, state, confidence: +confidence.toFixed(2), blastRadius, signals };
}

// =============================================================================
// 14. DECISION / STRATEGY / FRIO BRAKE
// =============================================================================

function chooseStrategy(evt, risk, cfg) {
  if (!cfg.enabled) return 'IGNORE';
  if (risk.state === 'STABLE') return 'OBSERVE';
  if (risk.state === 'WATCH') return 'WATCH';
  if (risk.state === 'SUSPICIOUS') return 'ALERT';
  if (risk.state === 'HIGH') return cfg.autonomy === 'observe' ? 'ALERT' : 'PROTECT';
  return cfg.autonomy === 'autonomous' ? 'CONTAIN' : 'PROTECT';
}

function brake(evt, risk, strategy, cfg) {
  const trust = trustLevel(evt.actorId, evt.guild, cfg);
  const maintenance = cfg.maintenance && new Date(cfg.maintenance.until).getTime() > now();
  if (['owner','self','trusted','trusted_bot'].includes(trust) && strategy === 'CONTAIN') return { allowed: false, strategy: 'ALERT', reason: `trusted:${trust}` };
  if (maintenance && strategy === 'CONTAIN') return { allowed: false, strategy: 'ALERT', reason: 'maintenance_window' };
  if (risk.confidence < .72 && strategy === 'CONTAIN') return { allowed: false, strategy: 'PROTECT', reason: 'low_confidence' };
  if (!evt.actorId && strategy === 'CONTAIN') return { allowed: false, strategy: 'PROTECT', reason: 'unknown_executor' };
  return { allowed: true, strategy, reason: 'ok' };
}

// =============================================================================
// 15. INCIDENT / AUDIT / EXPLAINABILITY
// =============================================================================

async function auditEvent(evt, risk, decision) {
  const row = {
    guild_id: evt.guildId, event_type: evt.type, actor_id: evt.actorId || null, target_id: evt.targetId || null,
    risk_score: risk.score, severity: risk.state, confidence: risk.confidence,
    signals: risk.signals.map(([name, weight]) => ({ name, weight })),
    decision: decision.strategy, metadata: { blastRadius: risk.blastRadius, brake: decision.brake, audit: evt.audit || null },
  };
  dbInsert('audit_events', row);
}

async function openIncident(evt, risk, decision) {
  health.incidents++;
  return dbInsert('incidents', {
    guild_id: evt.guildId, status: 'open', severity: risk.state, risk_score: risk.score,
    actor_id: evt.actorId || null, target_id: evt.targetId || null,
    title: `${evt.type} • ${risk.state}`,
    summary: `Sinais: ${risk.signals.map(x => x[0]).join(', ')}`,
    context: { eventId: evt.id, confidence: risk.confidence, blastRadius: risk.blastRadius, strategy: decision.strategy },
  });
}

async function sendSecurityLog(evt, cfg, risk, decision, incident = null) {
  if (!cfg.logs?.channelId) return;
  const ch = evt.guild.channels.cache.get(cfg.logs.channelId);
  if (!ch?.isTextBased()) return;
  const reasons = risk.signals.slice(0, 8).map(([n, w]) => `• ${n} (${w >= 0 ? '+' : ''}${w})`).join('\n') || '• Nenhum sinal crítico';
  const embed = new EmbedBuilder()
    .setTitle(`Frio Security • ${risk.state}`)
    .setDescription(`**Evento:** ${evt.type}\n**Risco:** ${risk.score}/100\n**Confiança:** ${Math.round(risk.confidence * 100)}%\n**Estratégia:** ${decision.strategy}\n\n${reasons}`)
    .addFields(
      { name: 'Executor', value: evt.actorId ? `<@${evt.actorId}>` : 'Não identificado', inline: true },
      { name: 'Alvo', value: evt.targetId ? `\`${evt.targetId}\`` : '—', inline: true },
      { name: 'Incidente', value: incident?.id ? `\`${incident.id}\`` : '—', inline: true },
    ).setTimestamp();
  ch.send({ embeds: [embed] }).catch(() => {});
}

// =============================================================================
// 16. ACTION ENGINE / IMMUNE / CONTAINMENT — somente ações defensivas autorizadas
// =============================================================================

async function executeStrategy(evt, cfg, risk, decision) {
  health.decisions++;
  let incident = null;
  if (['ALERT','PROTECT','CONTAIN'].includes(decision.strategy)) incident = await openIncident(evt, risk, decision);

  if (decision.strategy === 'CONTAIN' && decision.brake.allowed) {
    // Ação automática agressiva somente em cenário configurado + alta confiança.
    // Por padrão, não bane. emergencyBan precisa ser explicitamente habilitado pelo servidor.
    if (cfg.emergencyBan && evt.actorId && evt.actorId !== evt.guild.ownerId && evt.actorId !== client.user.id) {
      const member = await evt.guild.members.fetch(evt.actorId).catch(() => null);
      if (member?.bannable) {
        await member.ban({ reason: `Frio Security: contenção automática • risco ${risk.score}/100` }).then(() => health.actions++).catch(() => {});
      }
    }
  }

  if (risk.score >= cfg.thresholds.suspicious) await sendSecurityLog(evt, cfg, risk, decision, incident);
  return incident;
}

// =============================================================================
// 17. RESPONSE VALIDATION / AFTERMATH / RECOVERY HOOKS
// =============================================================================

async function verifyResponse(evt, risk, decision) {
  if (!['PROTECT','CONTAIN'].includes(decision.strategy)) return;
  // Reavaliação compacta: se o mesmo ator continuar ações destrutivas, memória sobe.
  if (evt.actorId) {
    const key = `${evt.guildId}:${evt.actorId}:post-response`;
    const prev = memory.risk.get(key) || { score: 0, seen: 0 };
    memory.risk.set(key, { score: Math.max(prev.score, risk.score), seen: prev.seen + 1 }, 120_000);
  }
}

// =============================================================================
// 17B. SHADOW / SERVER MAP / ASSETS / FLOW — persistência compacta
// =============================================================================

async function selectRows(table, guildId, extra = q => q) {
  if (!db) return [];
  try {
    let q = db.from(table).select('*').eq('guild_id', guildId);
    q = extra(q);
    const { data, error } = await q;
    if (error) throw error;
    return data || [];
  } catch (e) { health.dbErrors++; console.error(`[DB:${table}]`, e.message); return []; }
}

async function getFlows(guildId) {
  const cached = memory.flows.get(guildId); if (cached) return cached;
  const rows = await selectRows('security_flows', guildId, q => q.eq('enabled', true).order('priority'));
  memory.flows.set(guildId, rows); return rows;
}

async function getAssets(guildId) {
  const cached = memory.assets.get(guildId); if (cached) return cached;
  const rows = await selectRows('protected_assets', guildId);
  memory.assets.set(guildId, rows); return rows;
}

function serializeGuild(guild) {
  return {
    guild: { id: guild.id, name: guild.name, verificationLevel: guild.verificationLevel, defaultMessageNotifications: guild.defaultMessageNotifications },
    roles: guild.roles.cache.filter(r => !r.managed && r.id !== guild.id).map(r => ({ id:r.id,name:r.name,color:r.color,hoist:r.hoist,position:r.position,permissions:r.permissions.bitfield.toString(),mentionable:r.mentionable })),
    channels: guild.channels.cache.filter(c => !c.isThread?.()).map(c => ({ id:c.id,name:c.name,type:c.type,parentId:c.parentId,position:c.rawPosition,topic:'topic' in c ? c.topic : null,nsfw:'nsfw' in c ? c.nsfw : false,permissionOverwrites:c.permissionOverwrites?.cache?.map(o=>({id:o.id,type:o.type,allow:o.allow.bitfield.toString(),deny:o.deny.bitfield.toString()}))||[] })),
    createdAt: new Date().toISOString()
  };
}

async function createSnapshot(guild, reason='scheduled', createdBy=null) {
  const snapshot = serializeGuild(guild);
  const row = await dbInsert('snapshots', { guild_id:guild.id, kind:'security', reason, snapshot, created_by:createdBy });
  memory.snapshots.set(guild.id, row || { snapshot });
  return row || { snapshot };
}

async function shadowDiff(guild) {
  let snap = memory.snapshots.get(guild.id);
  if (!snap && db) {
    try { const {data}=await db.from('snapshots').select('*').eq('guild_id',guild.id).order('created_at',{ascending:false}).limit(1).maybeSingle(); snap=data; if(data) memory.snapshots.set(guild.id,data); } catch {}
  }
  if (!snap?.snapshot) return { available:false, changes:[] };
  const current=serializeGuild(guild), old=snap.snapshot, changes=[];
  const oldRoles=new Map((old.roles||[]).map(x=>[x.id,x])), curRoles=new Map(current.roles.map(x=>[x.id,x]));
  const oldCh=new Map((old.channels||[]).map(x=>[x.id,x])), curCh=new Map(current.channels.map(x=>[x.id,x]));
  for(const [id,x] of oldRoles) if(!curRoles.has(id)) changes.push({type:'ROLE_MISSING',id,name:x.name});
  for(const [id,x] of oldCh) if(!curCh.has(id)) changes.push({type:'CHANNEL_MISSING',id,name:x.name});
  for(const [id,x] of curRoles) if(!oldRoles.has(id)) changes.push({type:'ROLE_NEW',id,name:x.name});
  for(const [id,x] of curCh) if(!oldCh.has(id)) changes.push({type:'CHANNEL_NEW',id,name:x.name});
  return { available:true, snapshotAt:snap.created_at || old.createdAt, changes:changes.slice(0,50) };
}

function matchCondition(evt, risk, cond={}) {
  if (cond.minRisk != null && risk.score < cond.minRisk) return false;
  if (cond.actorBot != null) { const m=evt.guild.members.cache.get(evt.actorId); if(Boolean(m?.user?.bot)!==Boolean(cond.actorBot)) return false; }
  if (cond.eventType && cond.eventType !== evt.type) return false;
  if (cond.targetId && cond.targetId !== evt.targetId) return false;
  return true;
}

async function runConfiguredFlows(evt, cfg, risk, decision) {
  const flows=await getFlows(evt.guildId), results=[];
  for(const f of flows) {
    const trigger=f.trigger||{}; const triggerEvent=trigger.event||trigger.type; if(triggerEvent && triggerEvent!=='ANY' && triggerEvent!==evt.type && triggerEvent!=='*') continue;
    const conditions=Array.isArray(f.conditions)?f.conditions:[f.conditions||{}];
    if(!conditions.every(c=>matchCondition(evt,risk,c))) continue;
    if(f.mode==='simulation') { results.push({flow:f.name,simulation:true}); continue; }
    for(const a of (f.actions||[]).slice(0,12)) {
      if(a.type==='log') await sendSecurityLog(evt,cfg,risk,{...decision,strategy:'FLOW_LOG'});
      if(a.type==='incident') await openIncident(evt,risk,{...decision,strategy:'FLOW_INCIDENT'});
      if(a.type==='snapshot') await createSnapshot(evt.guild,`flow:${f.name}`,evt.actorId);
      if(a.type==='watch' && evt.actorId) await dbUpsert('watchlist',{guild_id:evt.guildId,user_id:evt.actorId,level:a.level||'reinforced',settings:{punish:false},reason:`Flow ${f.name}`,added_by:client.user.id},'guild_id,user_id');
    }
    results.push({flow:f.name,simulation:false});
  }
  return results;
}


function chainEvent(evt, risk) {
  const key=`${evt.guildId}:${evt.actorId||'unknown'}`, prev=memory.chains.get(key)||[];
  const next=[...prev.filter(x=>now()-x.ts<120000),{ts:evt.ts,type:evt.type,targetId:evt.targetId,risk:risk.score}].slice(-20);
  memory.chains.set(key,next); return next;
}

function forecast(chain, risk) {
  const destructive=chain.filter(x=>['CHANNEL_DELETE','ROLE_DELETE','WEBHOOK_UPDATE','GUILD_UPDATE','BAN_ADD'].includes(x.type)).length;
  if(risk.score>=85 && destructive>=2) return {level:'CRITICAL',next:'Mais alterações destrutivas são plausíveis; contenção autorizada deve ser priorizada.'};
  if(risk.score>=65) return {level:'HIGH',next:'A sequência está escalando; manter observação reforçada e preservar evidências.'};
  return {level:'LOW',next:'Sem projeção crítica suficiente.'};
}

async function explainGuild(guildId) {
  const p=memory.risk.get(`${guildId}:pulse`)||{score:0,state:'STABLE'};
  return `Pulse **${p.state}** • risco recente **${p.score}/100**. A Mind usa eventos observáveis, Audit Log quando disponível, sequência, confiança, recursos protegidos e políticas; não infere intenção pessoal como fato.`;
}

// =============================================================================
// 18. NATURAL CONFIGURATION / ASK / AUTORESPONSE
// =============================================================================

async function handleNaturalCommand(evt, cfg) {
  if (evt.type !== 'MESSAGE_CREATE' || !cfg.languageEnabled || !evt.raw) return false;
  const m = evt.raw;
  const mentioned = m.mentions.has(client.user);
  const prefixMind = normalizeText(m.content).startsWith('frio ');
  if (!mentioned && !prefixMind) return false;

  const parsed = parseLanguage(m);
  const member = m.member;

  if (parsed.intent === 'SECURITY_STATUS') {
    const recent = memory.risk.get(`${m.guildId}:pulse`) || { score: 0, state: 'STABLE' };
    await m.reply(`Estado atual: **${recent.state}** • risco recente **${recent.score}/100**.`).catch(() => {});
    return true;
  }

  if (parsed.intent === 'WATCH_MEMBER') {
    if (!hasCapability(member, cfg, 'security.configure')) { await m.reply('Você não possui autorização para alterar o monitoramento.').catch(() => {}); return true; }
    if (!parsed.targetId || parsed.confidence < .75) { await m.reply('Entendi que você quer monitorar alguém, mas preciso que marque exatamente o membro.').catch(() => {}); return true; }
    // Preview: não aplica silenciosamente.
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`confirm:watch:${parsed.targetId}`).setLabel('Confirmar').setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId('cancel:noop').setLabel('Cancelar').setStyle(ButtonStyle.Secondary),
    );
    memory.conversation.set(`${m.guildId}:${m.author.id}:pending`, { action: 'WATCH_MEMBER', targetId: parsed.targetId, createdAt: now() }, 60_000);
    await m.reply({ content: `Entendi: colocar <@${parsed.targetId}> em **monitoramento reforçado**, sem punição automática. Confirma?`, components: [row] }).catch(() => {});
    return true;
  }

  if (['BAN_MEMBER','KICK_MEMBER','TIMEOUT_MEMBER'].includes(parsed.intent)) {
    if (!hasCapability(member, cfg, 'moderation.execute')) { await m.reply('Você não possui autorização para executar essa ação.').catch(() => {}); return true; }
    if (!parsed.targetId || parsed.confidence < .8) { await m.reply('Não tenho confiança suficiente no alvo. Marque exatamente o membro.').catch(() => {}); return true; }
    await m.reply(`Entendi **${parsed.intent}** para <@${parsed.targetId}>. Por segurança, ações moderativas críticas usam o painel/comando confirmado.`).catch(() => {});
    return true;
  }

  if (parsed.confidence < .6) {
    await m.reply('Não consegui entender com segurança o que você quer fazer. Pode falar de outro jeito ou usar `/seguranca`.').catch(() => {});
    return true;
  }
  return false;
}

// =============================================================================
// 19. FRIO MIND — pipeline central
// =============================================================================

async function mind(evt) {
  if(!await licenseGate.enabled(evt.guildId))return;
  if (memory.dedupe.get(eventKey(evt))) return;
  memory.dedupe.set(eventKey(evt), true);

  const cfg = await getGuildConfig(evt.guildId);
  if (!cfg.enabled) return;

  // Linguagem natural é tratada cedo e ainda passa por autorização/preview.
  if (await handleNaturalCommand(evt, cfg)) return;

  // Audit só em eventos estruturais relevantes.
  if (evt.priority >= 3) await resolveAudit(evt);

  const assets = await getAssets(evt.guildId);
  const assetHit = assets.find(a => a.asset_id === evt.targetId);
  const signals = [...deriveSignals(evt, cfg), ...inspectContent(evt, cfg)];
  if (assetHit) signals.push(['PROTECTED_ASSET', clamp(Math.round((assetHit.importance || 50) / 2), 10, 50)]);
  const risk = evaluateRisk(evt, signals, cfg);
  await updateBehaviorProfile(evt, risk).catch(() => {});
  const chain = chainEvent(evt, risk);
  risk.forecast = forecast(chain, risk);
  const proposed = chooseStrategy(evt, risk, cfg);
  const b = brake(evt, risk, proposed, cfg);
  const decision = { strategy: b.strategy, brake: b, forecast: risk.forecast };

  memory.risk.set(`${evt.guildId}:pulse`, { score: risk.score, state: risk.state, ts: now() }, 120_000);
  if (evt.actorId) memory.risk.set(`${evt.guildId}:${evt.actorId}`, risk, 10 * 60_000);

  await auditEvent(evt, risk, decision);
  await sendDevGlobalLog(evt, risk, decision);
  await sendDetailedEventLog(evt, cfg, risk, decision);
  await runConfiguredFlows(evt, cfg, risk, decision);
  await executeStrategy(evt, cfg, risk, decision);
  await verifyResponse(evt, risk, decision);
}

// =============================================================================
// 19.9 LOG STUDIO v0.0.1 BETA — roteamento detalhado por evento
// =============================================================================

const LOG_EVENT_CATALOG = Object.freeze([
  ['message_delete','Mensagem apagada','messages'],['message_edit','Mensagem editada','messages'],['message_blocked','Mensagem bloqueada','messages'],['automod','AutoMod acionado','messages'],['link_blocked','Link bloqueado','messages'],['invite_blocked','Invite bloqueado','messages'],['spam','Spam / flood','messages'],['mass_mention','Menção em massa','messages'],
  ['member_join','Membro entrou','members'],['member_leave','Membro saiu','members'],['nickname_change','Nickname alterado','members'],['member_role_add','Cargo adicionado ao membro','members'],['member_role_remove','Cargo removido do membro','members'],
  ['role_create','Cargo criado','roles'],['role_update','Cargo editado','roles'],['role_delete','Cargo apagado','roles'],['permission_change','Permissões alteradas','roles'],['privilege_drift','Privilege Drift','roles'],
  ['channel_create','Canal criado','channels'],['channel_update','Canal editado','channels'],['channel_delete','Canal apagado','channels'],['category_update','Categoria alterada','channels'],['overwrite_update','Permissão de canal alterada','channels'],
  ['thread_create','Thread criada','channels'],['thread_update','Thread editada','channels'],['thread_delete','Thread apagada','channels'],
  ['webhook_create','Webhook criado','integrations'],['webhook_update','Webhook editado','integrations'],['webhook_delete','Webhook apagado','integrations'],['bot_join','Bot adicionado','integrations'],['bot_permission','Permissão de bot alterada','integrations'],
  ['ban','Banimento','moderation'],['unban','Desbanimento','moderation'],['kick','Expulsão','moderation'],['timeout','Castigo / timeout','moderation'],['warn','Aviso / warn','moderation'],['clear','Limpeza de mensagens','moderation'],['lock','Canal travado','moderation'],['unlock','Canal destravado','moderation'],
  ['voice_join','Entrou em call','voice'],['voice_leave','Saiu da call','voice'],['voice_move','Mudou de call','voice'],['voice_mute','Mute/deaf administrativo','voice'],
  ['guild_update','Servidor alterado','server'],['emoji_update','Emoji alterado','server'],['sticker_update','Sticker alterado','server'],['automod_rule','Regra AutoMod alterada','server'],
  ['anti_raid','Anti-Raid','security'],['anti_nuke','Anti-Nuke','security'],['protected_asset','Protected Asset','security'],['staff_integrity','Staff Integrity','security'],['watchlist','Watchlist','security'],['incident','Incidente','security'],
  ['mind_decision','Decisão da Mind','mind'],['natural_config','Configuração por frase','mind'],['autoresponse','AutoResponse','mind'],['flow_run','Flow executado','mind'],['shadow_diff','Shadow encontrou divergência','mind'],['snapshot','Snapshot','mind'],['recovery','Recovery','mind'],
  ['command_use','Comando usado','system'],['central_use','Central usada','system'],['dev_action','Ação DEV','system'],['config_change','Configuração alterada','system'],['error','Erro interno','system'],['rate_limit','Rate limit','system'],['gateway','Gateway / reconexão','system'],['memory','Memória / modo degradado','system']
]);
const LOG_CATEGORY_LABELS = Object.freeze({messages:'Mensagens',members:'Membros',roles:'Cargos e Permissões',channels:'Canais e Threads',integrations:'Bots e Webhooks',moderation:'Moderação',voice:'Call / Voz',server:'Servidor',security:'Segurança',mind:'Mind / Automação',system:'Sistema / Uso'});

function getLogRule(cfg,key){
  const r=cfg.logs?.events?.[key]||{};
  return {enabled:r.enabled!==false,channelId:r.channelId||null,detail:r.detail||'full',mention:r.mention||null};
}
function logChannelId(cfg,key){ const r=getLogRule(cfg,key); return r.enabled ? (r.channelId||cfg.logs?.channelId||null) : null; }
function logCategoryRows(){
  return [new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId('logs:category').setPlaceholder('Escolha uma categoria de logs').addOptions(Object.entries(LOG_CATEGORY_LABELS).map(([value,label])=>({label,value,description:`Configurar logs de ${label.toLowerCase()}`}))))];
}
function logsHomeText(cfg){
  const configured=LOG_EVENT_CATALOG.filter(([k])=>cfg.logs?.events?.[k]?.channelId).length;
  const disabled=LOG_EVENT_CATALOG.filter(([k])=>cfg.logs?.events?.[k]?.enabled===false).length;
  return `**FRIO SECURITY • LOG STUDIO — v0.0.1 BETA**\nConfigure cada evento separadamente.\n\n**Canal padrão:** ${cfg.logs?.channelId?`<#${cfg.logs.channelId}>`:'não configurado'}\n**Eventos disponíveis:** ${LOG_EVENT_CATALOG.length}\n**Com canal próprio:** ${configured}\n**Desativados:** ${disabled}\n\nEscolha uma categoria abaixo. Cada evento pode ficar **ON/OFF**, usar canal próprio ou herdar o canal padrão.`;
}
function logEventsRows(category,cfg){
  const items=LOG_EVENT_CATALOG.filter(x=>x[2]===category).slice(0,25);
  const select=new StringSelectMenuBuilder().setCustomId(`logs:event:${category}`).setPlaceholder(`Escolha um evento • ${LOG_CATEGORY_LABELS[category]||category}`)
    .addOptions(items.map(([key,label])=>{const r=getLogRule(cfg,key);return {label,value:key,description:`${r.enabled?'ON':'OFF'} • ${r.channelId?'canal próprio':'herda padrão'} • ${r.detail}`.slice(0,100)};}));
  return [new ActionRowBuilder().addComponents(select),new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('logs:home').setLabel('Voltar aos Logs').setStyle(ButtonStyle.Secondary))];
}
function logEventPanel(key,cfg){
  const item=LOG_EVENT_CATALOG.find(x=>x[0]===key); if(!item) return {content:'Evento de log não encontrado.',components:[]};
  const r=getLogRule(cfg,key); const inherited=!r.channelId;
  const content=`**LOG • ${item[1]}**\n**Estado:** ${r.enabled?'ON':'OFF'}\n**Canal:** ${r.channelId?`<#${r.channelId}>`:(cfg.logs?.channelId?`herdando <#${cfg.logs.channelId}>`:'nenhum')}\n**Detalhe:** ${r.detail}\n**Menção:** ${r.mention||'nenhuma'}\n\nEste log registra somente informações que o Discord disponibiliza ao bot. Alterações administrativas tentam correlacionar o executor com o Audit Log quando possível.`;
  return {content,components:[
    new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`logs:toggle:${key}`).setLabel(r.enabled?'Desativar':'Ativar').setStyle(r.enabled?ButtonStyle.Danger:ButtonStyle.Success),new ButtonBuilder().setCustomId(`logs:detail:${key}`).setLabel('Detalhe').setStyle(ButtonStyle.Secondary),new ButtonBuilder().setCustomId(`logs:inherit:${key}`).setLabel(inherited?'Herdando padrão':'Usar padrão').setStyle(ButtonStyle.Secondary)),
    new ActionRowBuilder().addComponents(new ChannelSelectMenuBuilder().setCustomId(`logs:channel:${key}`).setPlaceholder('Selecionar canal deste log').setMinValues(1).setMaxValues(1)),
    new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`logs:back:${item[2]}`).setLabel('Voltar').setStyle(ButtonStyle.Secondary),new ButtonBuilder().setCustomId('logs:home').setLabel('Início dos Logs').setStyle(ButtonStyle.Secondary))
  ]};
}
async function saveLogConfig(guildId,cfg,userId,eventType,metadata={}){
  await dbUpsert('guild_configs',{guild_id:guildId,config:cfg},'guild_id'); memory.guildConfig.set(guildId,cfg);
  await auditControl(guildId,userId,'LOG_CONFIG_CHANGE',{eventType,...metadata});
}

function eventLogKeys(evt){
  const map={MESSAGE_DELETE:['message_delete'],MESSAGE_UPDATE:['message_edit'],MEMBER_JOIN:['member_join'],MEMBER_LEAVE:['member_leave'],ROLE_CREATE:['role_create'],ROLE_UPDATE:['role_update'],ROLE_DELETE:['role_delete'],CHANNEL_CREATE:['channel_create'],CHANNEL_UPDATE:['channel_update'],CHANNEL_DELETE:['channel_delete'],THREAD_CREATE:['thread_create'],THREAD_DELETE:['thread_delete'],WEBHOOK_UPDATE:['webhook_update'],BAN_ADD:['ban'],BAN_REMOVE:['unban'],GUILD_UPDATE:['guild_update'],EMOJI_CREATE:['emoji_update'],EMOJI_UPDATE:['emoji_update'],EMOJI_DELETE:['emoji_update'],STICKER_CREATE:['sticker_update'],STICKER_UPDATE:['sticker_update'],STICKER_DELETE:['sticker_update'],AUTOMOD_RULE_CREATE:['automod_rule'],AUTOMOD_RULE_UPDATE:['automod_rule'],AUTOMOD_RULE_DELETE:['automod_rule'],AUTOMOD_ACTION:['automod']};
  if(evt.type==='MEMBER_UPDATE'){
    const out=[]; if(evt.data?.addedRoles?.length) out.push('member_role_add'); if(evt.data?.removedRoles?.length) out.push('member_role_remove'); if(evt.data?.oldNick!==evt.data?.newNick) out.push('nickname_change'); return out;
  }
  if(evt.type==='VOICE_STATE'){
    const out=[]; if(!evt.data?.from&&evt.data?.to) out.push('voice_join'); else if(evt.data?.from&&!evt.data?.to) out.push('voice_leave'); else if(evt.data?.from!==evt.data?.to) out.push('voice_move'); if(evt.data?.mute||evt.data?.deaf) out.push('voice_mute'); return out;
  }
  return map[evt.type]||[];
}
async function sendDetailedEventLog(evt,cfg,risk,decision){
  for(const key of eventLogKeys(evt)){
    const channelId=logChannelId(cfg,key); if(!channelId) continue;
    const ch=evt.guild.channels.cache.get(channelId); if(!ch?.isTextBased()) continue;
    const item=LOG_EVENT_CATALOG.find(x=>x[0]===key); const rule=getLogRule(cfg,key);
    const lines=[`**Evento:** ${item?.[1]||key}`,`**Horário:** <t:${Math.floor(evt.ts/1000)}:F>`,`**Executor:** ${evt.actorId?`<@${evt.actorId}>`:'não identificado'}`,`**Alvo:** ${evt.targetId?`\`${evt.targetId}\``:'—'}`];
    if(rule.detail!=='compact') lines.push(`**Risco:** ${risk.score}/100 (${risk.state})`,`**Confiança:** ${Math.round(risk.confidence*100)}%`,`**Decisão:** ${decision.strategy}`);
    if(rule.detail==='technical') lines.push(`**Event ID:** \`${evt.id}\``,`**Tipo interno:** \`${evt.type}\``,`**Audit:** ${evt.audit?.executorId?`executor ${evt.audit.executorId}`:'sem correlação conclusiva'}`);
    const embed=new EmbedBuilder().setTitle(`Frio Logs • ${item?.[1]||key}`).setDescription(lines.join('\n')).setTimestamp();
    if(rule.detail==='technical'&&evt.data) embed.addFields({name:'Dados',value:'```json\n'+safeJson(evt.data).slice(0,900)+'\n```'});
    await ch.send({content:rule.mention||undefined,embeds:[embed]}).catch(()=>{});
  }
}


async function sendDevGlobalLog(evt,risk,decision){
  const cfg=await getDevGlobalLogConfig(); if(!cfg?.enabled||!cfg.channelId||!['DANGER','CRITICAL'].includes(risk.state))return;
  const channel=client.channels.cache.get(String(cfg.channelId)); if(!channel?.isTextBased())return;
  await channel.send({embeds:[new EmbedBuilder().setTitle('Frio Security • Alerta operacional').setDescription(`Produto: Security\nNível: ${risk.state}\nEstado: ${decision.strategy}\nConsulte os detalhes no servidor autorizado.`).setTimestamp()],allowedMentions:{parse:[]}}).catch(()=>{});
}

async function queryUserAuditLogs(userId,guildId=null,limit=1000){
  if(!db) return [];
  try{
    let q=db.from('audit_events').select('*').or(`actor_id.eq.${userId},target_id.eq.${userId}`).order('created_at',{ascending:false}).limit(limit);
    if(guildId) q=q.eq('guild_id',guildId);
    const {data,error}=await q; if(error) throw error; return data||[];
  }catch(e){health.dbErrors++;console.error('[USER LOGS:audit]',e.message);return[];}
}
async function queryUserModerationLogs(userId,guildId=null,limit=500){
  if(!db) return [];
  try{
    let q=db.from('moderation_cases').select('*').or(`target_id.eq.${userId},moderator_id.eq.${userId}`).order('created_at',{ascending:false}).limit(limit);
    if(guildId) q=q.eq('guild_id',guildId);
    const {data,error}=await q; if(error) throw error; return data||[];
  }catch(e){health.dbErrors++;console.error('[USER LOGS:moderation]',e.message);return[];}
}
function buildUserLogsHtml(user,audits,cases,scopeLabel){
  const guildName=id=>client.guilds.cache.get(String(id))?.name||'Servidor não disponível em cache';
  const rows=audits.map(x=>({ts:x.created_at,kind:'Auditoria',guild:x.guild_id,type:x.event_type,role:x.actor_id===user.id&&x.target_id===user.id?'Executor e alvo':x.actor_id===user.id?'Executor':'Alvo',risk:`${x.risk_score}/100 • ${x.severity}`,decision:x.decision||'—',details:x.metadata||{}}))
    .concat(cases.map(x=>({ts:x.created_at,kind:'Moderação',guild:x.guild_id,type:x.action,role:x.moderator_id===user.id?'Moderador':'Alvo',risk:'—',decision:x.reason||'—',details:x.metadata||{}})))
    .sort((a,b)=>new Date(b.ts)-new Date(a.ts));
  const trs=rows.map((r,i)=>`<tr><td>${i+1}</td><td>${htmlEscape(new Date(r.ts).toLocaleString('pt-BR'))}</td><td><b>${htmlEscape(guildName(r.guild))}</b><br><code>${htmlEscape(r.guild)}</code></td><td>${htmlEscape(r.kind)}</td><td><code>${htmlEscape(r.type)}</code></td><td>${htmlEscape(r.role)}</td><td>${htmlEscape(r.risk)}</td><td>${htmlEscape(r.decision)}</td><td><details><summary>ver</summary><pre>${htmlEscape(JSON.stringify(r.details,null,2))}</pre></details></td></tr>`).join('');
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Frio Security • Logs ${htmlEscape(user.tag)}</title><style>body{margin:0;background:#07101f;color:#eaf2ff;font:14px system-ui,-apple-system,Segoe UI,sans-serif}.wrap{max-width:1500px;margin:auto;padding:28px}.hero{background:linear-gradient(135deg,#0b1830,#102a56);border:1px solid #23477e;border-radius:20px;padding:24px;margin-bottom:18px}.hero h1{margin:0 0 8px}.muted{color:#9db1cf}.stats{display:flex;gap:12px;flex-wrap:wrap;margin-top:18px}.stat{background:#09162a;border:1px solid #1d3b69;border-radius:14px;padding:12px 16px}.table{overflow:auto;background:#091322;border:1px solid #1b3458;border-radius:16px}table{width:100%;border-collapse:collapse;min-width:1250px}th,td{padding:11px;border-bottom:1px solid #162b49;text-align:left;vertical-align:top}th{position:sticky;top:0;background:#0d1d34;color:#8ec5ff}code,pre{color:#b9d8ff}pre{white-space:pre-wrap;max-width:500px}.empty{padding:30px;text-align:center}.foot{margin-top:16px;color:#7187a8}</style></head><body><div class="wrap"><section class="hero"><h1>FRIO SECURITY • USER LOG REPORT</h1><div><b>${htmlEscape(user.tag)}</b> • <code>${htmlEscape(user.id)}</code></div><div class="muted">Escopo: ${htmlEscape(scopeLabel)} • Gerado em ${htmlEscape(new Date().toLocaleString('pt-BR'))}</div><div class="stats"><div class="stat"><b>${audits.length}</b><br><span class="muted">eventos de auditoria</span></div><div class="stat"><b>${cases.length}</b><br><span class="muted">casos de moderação</span></div><div class="stat"><b>${rows.length}</b><br><span class="muted">registros no relatório</span></div></div></section><div class="table">${rows.length?`<table><thead><tr><th>#</th><th>Data</th><th>Servidor</th><th>Fonte</th><th>Evento</th><th>Papel</th><th>Risco</th><th>Decisão/Motivo</th><th>Detalhes</th></tr></thead><tbody>${trs}</tbody></table>`:'<div class="empty">Nenhum registro encontrado neste escopo.</div>'}</div><div class="foot">Relatório gerado pelo Frio Security. Eventos sem atribuição conclusiva permanecem como não identificados; o relatório não inventa dados ausentes.</div></div></body></html>`;
}
async function queryServerAuditLogs(guildId,limit=2500){
  if(!db) return [];
  try{ const {data,error}=await db.from('audit_events').select('*').eq('guild_id',String(guildId)).order('created_at',{ascending:false}).limit(limit); if(error) throw error; return data||[]; }
  catch(e){health.dbErrors++;console.error('[SERVER LOGS:audit]',e.message);return[];}
}
async function queryServerModerationLogs(guildId,limit=1000){
  if(!db) return [];
  try{ const {data,error}=await db.from('moderation_cases').select('*').eq('guild_id',String(guildId)).order('created_at',{ascending:false}).limit(limit); if(error) throw error; return data||[]; }
  catch(e){health.dbErrors++;console.error('[SERVER LOGS:moderation]',e.message);return[];}
}
function buildServerLogsHtml(guildId,guildName,audits,cases){
  const rows=audits.map(x=>({ts:x.created_at,kind:'Auditoria',type:x.event_type,actor:x.actor_id||'Não identificado',target:x.target_id||'—',risk:`${x.risk_score??0}/100 • ${x.severity||'—'}`,decision:x.decision||'—',details:x.metadata||{}}))
    .concat(cases.map(x=>({ts:x.created_at,kind:'Moderação',type:x.action,actor:x.moderator_id||'Não identificado',target:x.target_id||'—',risk:'—',decision:x.reason||'—',details:x.metadata||{}})))
    .sort((a,b)=>new Date(b.ts)-new Date(a.ts));
  const trs=rows.map((r,i)=>`<tr><td>${i+1}</td><td>${htmlEscape(new Date(r.ts).toLocaleString('pt-BR'))}</td><td>${htmlEscape(r.kind)}</td><td><code>${htmlEscape(r.type)}</code></td><td><code>${htmlEscape(r.actor)}</code></td><td><code>${htmlEscape(r.target)}</code></td><td>${htmlEscape(r.risk)}</td><td>${htmlEscape(r.decision)}</td><td><details><summary>ver</summary><pre>${htmlEscape(JSON.stringify(r.details,null,2))}</pre></details></td></tr>`).join('');
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Frio Security • Server Logs ${htmlEscape(guildName)}</title><style>body{margin:0;background:#07101f;color:#eaf2ff;font:14px system-ui,-apple-system,Segoe UI,sans-serif}.wrap{max-width:1500px;margin:auto;padding:28px}.hero{background:linear-gradient(135deg,#0b1830,#102a56);border:1px solid #23477e;border-radius:20px;padding:24px;margin-bottom:18px}.muted{color:#9db1cf}.stats{display:flex;gap:12px;flex-wrap:wrap;margin-top:18px}.stat{background:#09162a;border:1px solid #1d3b69;border-radius:14px;padding:12px 16px}.table{overflow:auto;background:#091322;border:1px solid #1b3458;border-radius:16px}table{width:100%;border-collapse:collapse;min-width:1250px}th,td{padding:11px;border-bottom:1px solid #162b49;text-align:left;vertical-align:top}th{position:sticky;top:0;background:#0d1d34;color:#8ec5ff}code,pre{color:#b9d8ff}pre{white-space:pre-wrap;max-width:500px}.empty{padding:30px;text-align:center}.foot{margin-top:16px;color:#7187a8}</style></head><body><div class="wrap"><section class="hero"><h1>FRIO SECURITY • SERVER LOG REPORT</h1><div><b>${htmlEscape(guildName)}</b> • <code>${htmlEscape(guildId)}</code></div><div class="muted">Relatório DEV • Gerado em ${htmlEscape(new Date().toLocaleString('pt-BR'))}</div><div class="stats"><div class="stat"><b>${audits.length}</b><br><span class="muted">eventos de auditoria</span></div><div class="stat"><b>${cases.length}</b><br><span class="muted">casos de moderação</span></div><div class="stat"><b>${rows.length}</b><br><span class="muted">registros</span></div></div></section><div class="table">${rows.length?`<table><thead><tr><th>#</th><th>Data</th><th>Fonte</th><th>Evento</th><th>Executor</th><th>Alvo</th><th>Risco</th><th>Decisão/Motivo</th><th>Detalhes</th></tr></thead><tbody>${trs}</tbody></table>`:'<div class="empty">Nenhum registro encontrado para este servidor.</div>'}</div><div class="foot">Relatório DEV gerado pelo Frio Security. Dados ausentes do Discord/Audit Log permanecem como não identificados.</div></div></body></html>`;
}
async function sendServerLogReport(message,guildId){
  if(!isFrioDeveloper(message.author.id)) return message.reply('Este comando de logs por servidor é exclusivo dos developers oficiais do Frio Security.');
  if(String(guildId)!==message.guild.id||!isGuildOwnerOrAdmin(message.member))return message.reply('Relatórios detalhados exigem autorização administrativa no servidor consultado.');
  if(!/^\d{15,22}$/.test(String(guildId||''))) return message.reply('Uso: `.logs server ID_DO_SERVIDOR`');
  const guild=client.guilds.cache.get(String(guildId));
  const [audits,cases]=await Promise.all([queryServerAuditLogs(guildId),queryServerModerationLogs(guildId)]);
  if(!guild && !audits.length && !cases.length) return message.reply('Não encontrei esse servidor na instância nem registros dele no banco. Confira o ID.');
  const guildName=guild?.name||'Servidor fora do cache';
  const html=buildServerLogsHtml(String(guildId),guildName,audits,cases);
  const file=new AttachmentBuilder(Buffer.from(html,'utf8'),{name:`frio-server-logs-${guildId}.html`,description:`Logs do servidor ${guildName}`});
  await auditControl(message.guild.id,message.author.id,'SERVER_LOG_REPORT',{targetGuildId:String(guildId),auditCount:audits.length,caseCount:cases.length});
  return message.author.send({content:`**Frio Security • Relatório de Servidor**\nServidor: **${guildName}** • \`${guildId}\`\nAuditoria: **${audits.length}** • Moderação: **${cases.length}**\nHTML completo anexado abaixo.`,files:[file]});
}

async function sendUserLogReport(message,target){
  const dev=isFrioDeveloper(message.author.id);
  const privileged=isGuildOwnerOrAdmin(message.member);
  if(!privileged) return message.reply('Este comando é restrito a developers oficiais, dono do servidor ou administradores.');
  const guildScope=message.guild.id;
  const scopeLabel='Servidor atual • '+message.guild.name;
  const [audits,cases]=await Promise.all([queryUserAuditLogs(target.id,guildScope),queryUserModerationLogs(target.id,guildScope)]);
  const html=buildUserLogsHtml(target,audits,cases,scopeLabel);
  const file=new AttachmentBuilder(Buffer.from(html,'utf8'),{name:`frio-logs-${target.id}.html`,description:`Logs do usuário ${target.tag}`});
  await auditControl(message.guild.id,message.author.id,'USER_LOG_REPORT',{targetId:target.id,scope:'guild',auditCount:audits.length,caseCount:cases.length});
  return message.author.send({content:`**Frio Security • Relatório de Logs**\nUsuário: ${target} • \`${target.id}\`\nEscopo: **${scopeLabel}**\nAuditoria: **${audits.length}** • Moderação: **${cases.length}**\nHTML completo anexado abaixo.`,files:[file]});
}

// =============================================================================
// 20. SLASH COMMANDS — poucas portas, muita profundidade
// =============================================================================

const slash = [
  new SlashCommandBuilder().setName('central').setDescription('Central operacional completa do Frio Security'),
  new SlashCommandBuilder().setName('dev').setDescription('Central técnica dos desenvolvedores autorizados'),
  new SlashCommandBuilder().setName('seguranca').setDescription('Central completa do Frio Security'),
  new SlashCommandBuilder().setName('mod').setDescription('Central rápida de moderação'),
  new SlashCommandBuilder().setName('incidente').setDescription('Consultar incidentes de segurança'),
  new SlashCommandBuilder().setName('info').setDescription('Informações rápidas do servidor e segurança'),
  new SlashCommandBuilder().setName('ajuda').setDescription('Ajuda e comandos do Frio Security'),
].map(x => x.toJSON());

async function registerCommands() {
  if (!ENV.TOKEN || !ENV.CLIENT_ID) return;
  const rest = new REST({ version: '10' }).setToken(ENV.TOKEN);
  await rest.put(Routes.applicationCommands(ENV.CLIENT_ID), { body: slash });
  console.log(`[COMMANDS] ${slash.length} comandos globais registrados.`);
}

function securityPanel() {
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('security:protection').setLabel('Proteção').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId('security:monitor').setLabel('Monitorar').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('security:mind').setLabel('Mind').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId('security:responses').setLabel('Respostas').setStyle(ButtonStyle.Secondary),
    ),
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('security:logs').setLabel('Logs').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('security:advanced').setLabel('Avançado').setStyle(ButtonStyle.Secondary),
    ),
  ];
}

// =============================================================================
// 20.1 CENTRAL v0.0.1 BETA — UI unificada, LOG STUDIO e DEV Center
// =============================================================================

const CENTRAL_CATEGORIES = [
  ['protection','Proteção'],['raid','Anti-Raid'],['nuke','Anti-Nuke'],['automod','AutoMod'],
  ['bots','Bots / Bot Gate'],['staff','Staff Integrity'],['monitor','Monitoramento'],['roles','Cargos'],
  ['logs','Logs'],['audit','Auditoria'],['voice','Call / Voz'],['usage','Uso do Bot'],['mind','Mind'],
  ['language','Frases'],['responses','AutoResponse'],['flows','Flows'],['shadow','Shadow'],['recovery','Recovery'],
  ['incidents','Incidentes'],['assets','Protected Assets'],['trust','Trust Fabric'],['maintenance','Change Windows'],
  ['moderation','Moderação'],['attachments','Arquivos / Fotos'],['performance','Performance'],['general','Geral'],
  ['diagnostic','Diagnóstico'],['advanced','Avançado']
];

function centralMenu(){
  return new ActionRowBuilder().addComponents(new StringSelectMenuBuilder()
    .setCustomId('central:category').setPlaceholder('Pesquisar/selecionar área da Central')
    .addOptions(CENTRAL_CATEGORIES.slice(0,25).map(([value,label])=>({label,value,description:`Configurar ${label}`.slice(0,100)}))));
}
function centralNav(){ return [
  centralMenu(),
  new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('central:search').setLabel('Pesquisar').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('central:roles').setLabel('Cargos').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('central:logs').setLabel('Logs').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('central:help').setLabel('Como funciona').setStyle(ButtonStyle.Secondary),
  )
]; }
function centralText(cfg){
  const p=cfg.mode||'balanced'; return `**FRIO SECURITY • CENTRAL**\nPainel operacional único. Tudo converge para Config Engine → Brake → Verify → Audit.\n\n**Preset:** ${p} • **Autonomia:** ${cfg.autonomy} • **Anti-Raid:** ${cfg.raid?.enabled?'ON':'OFF'} • **Anti-Nuke:** ${cfg.antiNuke?.enabled?'ON':'OFF'}\n**Mind:** ${cfg.mind?.enabled?'ON':'OFF'} • **Shadow:** ${cfg.mind?.shadow?'ON':'OFF'} • **Recovery:** ${cfg.recovery?.enabled?'ON':'OFF'}\n\nUse **Pesquisar** para localizar funções. Cargos de segurança só podem ser inicializados pelo owner ou developer autorizado.`; }
function devPanel(){ return [new ActionRowBuilder().addComponents(
  new ButtonBuilder().setCustomId('dev:call').setLabel('Call').setStyle(ButtonStyle.Primary),
  new ButtonBuilder().setCustomId('dev:diagnostic').setLabel('Diagnóstico').setStyle(ButtonStyle.Secondary),
  new ButtonBuilder().setCustomId('dev:performance').setLabel('Performance').setStyle(ButtonStyle.Secondary),
  new ButtonBuilder().setCustomId('dev:config').setLabel('Config').setStyle(ButtonStyle.Secondary),
  new ButtonBuilder().setCustomId('dev:close').setLabel('Fechar').setStyle(ButtonStyle.Danger),
)]; }
function devCallPanel(guild){
  const conn=getVoiceConnection(guild.id); const ch=conn?.joinConfig?.channelId;
  return {content:`**FRIO SECURITY • DEV CALL**\nStatus: **${conn?'Conectado':'Desconectado'}**\nCanal: ${ch?`<#${ch}>`:'Nenhum'}\nEste painel controla apenas presença em voz; não grava, ouve ou transcreve áudio.`,components:[new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('devcall:join').setLabel('Entrar na call').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId('devcall:leave').setLabel('Sair da call').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId('devcall:refresh').setLabel('Atualizar').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('devcall:close').setLabel('Fechar').setStyle(ButtonStyle.Secondary),
  )]};
}
async function auditControl(guildId,userId,type,data={}){
  return dbInsert('audit_events',{guild_id:guildId,event_type:type,actor_id:userId,risk_score:0,severity:'STABLE',confidence:1,signals:[],decision:'CONTROL',metadata:{...data,source:'control'}}).catch(()=>null);
}
async function openCentralMessage(message){
  const cfg=await getGuildConfig(message.guild.id);
  if(!hasCapability(message.member,cfg,'security.configure') && message.guild.ownerId!==message.author.id && !isFrioDeveloper(message.author.id)) return message.reply('Você não possui acesso à Central.');
  await auditControl(message.guild.id,message.author.id,'CENTRAL_OPEN',{via:'prefix'});
  return message.reply({content:centralText(cfg),components:centralNav()});
}
async function openDevMessage(message){
  if(!isFrioDeveloper(message.author.id)) return message.reply('Este painel é exclusivo dos developers autorizados.');
  await auditControl(message.guild.id,message.author.id,'DEV_OPEN',{via:'prefix'});
  return message.reply({content:DEV_HELP_PAGES.home,components:devHelpComponents()});
}
async function openDevCallMessage(message){
  if(!isFrioDeveloper(message.author.id)) return message.reply('Este painel é exclusivo dos developers autorizados.');
  await auditControl(message.guild.id,message.author.id,'DEV_CALL_PANEL_OPEN',{via:'prefix'});
  return message.reply(devCallPanel(message.guild));
}



// =============================================================================
// 20.2 HELP CENTER — ajuda normal e manual DEV separados
// =============================================================================
function isHelpAdmin(member){
  return !!member && (isFrioDeveloper(member.id) || member.guild.ownerId===member.id || member.permissions.has(PermissionFlagsBits.Administrator));
}
const NORMAL_HELP_PAGES={
  home:`**FRIO SECURITY • AJUDA ADMINISTRATIVA**\nCentral de ajuda para **developers, dono e administradores**.\n\nEscolha uma categoria abaixo. A ajuda mostra comandos normais, segurança, moderação, logs e consultas. Funções exclusivas de desenvolvimento ficam no **/dev**.`,
  slash:`**SLASH COMMANDS**\n• \`/central\` — abre a configuração completa do servidor.\n• \`/seguranca\` — abre a central rápida de proteção.\n• \`/mod\` — ajuda rápida de moderação.\n• \`/incidente\` — consulta incidentes recentes.\n• \`/info\` — Pulse, risco, ping, RAM e Shadow.\n• \`/ajuda\` — abre esta ajuda.\n\nOs controles exibidos dependem da sua autorização no servidor.`,
  prefix:`**COMANDOS DE PREFIXO**\n• \`+status\`, \`+info\`, \`+ping\`, \`+ram\`, \`+uptime\` — saúde do Frio.\n• \`+central\` — abre a Central. Aliases: \`.central\`, \`!central\`, \`?central\`.\n• \`+user @user\` — ID do usuário.\n• \`+server\` — dados do servidor.\n• \`+bot\` — dados da instância.\n• \`+watch @user\` — inicia fluxo de monitoramento.\n• \`+snapshot\` / \`+shadow\` — Shadow e snapshots.\n• \`+incident\` / \`+audit\` — consulta de segurança.\n• \`.logs @user\` — relatório HTML; owner/admin vê a guild atual e DEV pode usar escopo global.`,
  mod:`**MODERAÇÃO**\n• \`+ban @user [motivo]\` — banimento com hierarchy check.\n• \`+kick @user [motivo]\` / \`+expulsar\` — expulsão.\n• \`+timeout @user <tempo>\` / \`+castigo\` — castigo temporário.\n• \`+clear <qtd>\` — limpa mensagens dentro dos limites do Discord.\n• \`+lock\` / \`+unlock\` — trava/destrava o canal.\n• \`+lockall\` / \`+unlockall\` — operação ampla, auditada.\n• \`+nick @user nome\` — altera apelido quando a hierarquia permitir.`,
  security:`**SEGURANÇA E LOGS**\n• \`/central → Logs\` — Log Studio detalhado por evento.\n• Anti-Raid/Anti-Nuke/Mind/Shadow ficam configuráveis na Central.\n• \`.logs @user\` gera relatório de auditoria do usuário.\n• Alterações críticas passam por autorização, hierarchy, Brake e auditoria.\n\nUse \`/info\` para entender o estado atual antes de alterar uma proteção.`
};
function normalHelpComponents(){return [
  new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('help:home').setLabel('Início').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('help:slash').setLabel('Slash /').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('help:prefix').setLabel('Prefixos').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('help:mod').setLabel('Moderação').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('help:security').setLabel('Segurança / Logs').setStyle(ButtonStyle.Secondary),
  )
];}
const DEV_HELP_PAGES={
  home:`**FRIO SECURITY • DEV MANUAL**\nManual técnico exclusivo dos developers oficiais.\n\nAqui ficam separados **slash commands**, **prefixos/aliases**, DEV Global Logs, Call Center e diagnóstico. Toda ação técnica relevante continua auditada.`,
  slash:`**DEV • SLASH COMMANDS**\n• \`/dev\` — abre este manual/DEV Center.\n• \`/central\` — Central operacional da guild.\n• \`/info\` — diagnóstico resumido.\n• \`/incidente\` — incidentes da guild.\n• \`/ajuda\` — ajuda administrativa normal.\n\nO \`/dev\` é exclusivo dos IDs presentes em \`FRIO_DEVELOPERS\`.`,
  prefix:`**DEV • PREFIXOS E ALIASES**\n• \`+dev\`, \`.dev\`, \`!dev\`, \`?dev\` — abre o DEV Center/manual.\n• \`+call\`, \`.call\`, \`!call\`, \`?call\` — DEV Call Center.\n• \`.devlogs aqui\` — fixa o canal global de logs nesta guild/canal.\n• \`.devlogs status\` — mostra a configuração global.\n• \`.devlogs off\` — desliga o encaminhamento global.\n• \`.logs @user\` — relatório HTML global quando executado por DEV.\n• \`+central/.central/!central/?central\` — abre a Central.`,
  call:`**DEV • CALL CENTER**\n\`.call\`, \`+call\`, \`!call\` ou \`?call\` abre o painel.\n• **Entrar na call** — conecta no canal de voz do developer quando permitido.\n• **Sair da call** — desconecta.\n• **Atualizar** — atualiza o estado do painel.\n\nO Frio **não grava, escuta nem transcreve áudio**.`,
  logs:`**DEV • GLOBAL LOGS**\n• \`.devlogs aqui\` — canal central que recebe logs encaminhados das guilds da instância.\n• \`.devlogs status\` — consulta destino.\n• \`.devlogs off\` — desativa.\n• \`.logs @user\` — exporta relatório HTML global de auditoria/moderação disponível no banco.\n\nLogs identificam guild e evento; dados ausentes no Discord não são inventados.`,
  diagnostic:`**DEV • DIAGNÓSTICO**\nO DEV Center reúne diagnóstico de gateway, ping, RAM/300 MB, configuração, permissões e estado operacional.\n\nAções DEV devem permanecer visíveis na auditoria; acesso DEV não é imunidade nem modo invisível.`
};
function devHelpComponents(){return [
  new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('devhelp:home').setLabel('Manual').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('devhelp:slash').setLabel('Slash /').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('devhelp:prefix').setLabel('Prefixos').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('devhelp:call').setLabel('Call').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('devhelp:logs').setLabel('Global Logs').setStyle(ButtonStyle.Secondary),
  ),
  new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('devhelp:diagnostic').setLabel('Diagnóstico').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('devhelp:panel').setLabel('Painel DEV').setStyle(ButtonStyle.Success),
  )
];}

// =============================================================================
// 21. INTERACTION ROUTER CENTRAL — acknowledgement rápido
// =============================================================================

client.on(Events.InteractionCreate, async interaction => {
  if (!interaction.inGuild()) return;
  try {
    if(!await licenseGate.enabled(interaction.guildId))return interaction.reply({content:"Licença indisponível. Consulte o Frio Manager.",ephemeral:true});
    if (interaction.isChatInputCommand()) {
      await interaction.deferReply({ ephemeral: true });
      const cfg = await getGuildConfig(interaction.guildId);
      if (interaction.commandName === 'central') {
        if (!hasCapability(interaction.member,cfg,'security.configure') && interaction.guild.ownerId!==interaction.user.id && !isFrioDeveloper(interaction.user.id)) return interaction.editReply('Você não possui acesso à Central.');
        await auditControl(interaction.guildId,interaction.user.id,'CENTRAL_OPEN',{via:'slash'});
        return interaction.editReply({content:centralText(cfg),components:centralNav()});
      }
      if (interaction.commandName === 'dev') {
        if (!isFrioDeveloper(interaction.user.id)) return interaction.editReply('Este painel é exclusivo dos developers autorizados.');
        await auditControl(interaction.guildId,interaction.user.id,'DEV_OPEN',{via:'slash'});
        return interaction.editReply({content:DEV_HELP_PAGES.home,components:devHelpComponents()});
      }
      if (interaction.commandName === 'seguranca') {
        if (!hasCapability(interaction.member, cfg, 'security.configure')) return interaction.editReply('Você não possui acesso à configuração de segurança.');
        return interaction.editReply({ content: '**Frio Security • Central**\nConfigure o sistema por categorias. A Mind continua ativa por baixo.', components: securityPanel() });
      }
      if (interaction.commandName === 'info') {
        const pulse = memory.risk.get(`${interaction.guildId}:pulse`) || { score: 0, state: 'STABLE' };
        const diff=await shadowDiff(interaction.guild);
        return interaction.editReply(`**Frio Mind:** online\n**Pulse:** ${pulse.state}\n**Risco recente:** ${pulse.score}/100\n**Ping:** ${client.ws.ping}ms\n**RAM:** ${rssMB()}/${MEMORY_BUDGET_MB} MB\n**Shadow:** ${diff.available?`${diff.changes.length} divergência(s)`:'sem snapshot'}`);
      }
      if (interaction.commandName === 'ajuda') { if(!isHelpAdmin(interaction.member)) return interaction.editReply('O `/ajuda` administrativo é restrito a developers, dono do servidor e administradores.'); await auditControl(interaction.guildId,interaction.user.id,'HELP_OPEN',{via:'slash'}); return interaction.editReply({content:NORMAL_HELP_PAGES.home,components:normalHelpComponents()}); }
      if (interaction.commandName === 'incidente') {
        if (!hasCapability(interaction.member,cfg,'audit.view')) return interaction.editReply('Autorização insuficiente.');
        const rows=await selectRows('incidents',interaction.guildId,q=>q.order('created_at',{ascending:false}).limit(5));
        if(!rows.length) return interaction.editReply('Nenhum incidente registrado.');
        return interaction.editReply(rows.map(x=>`• **${x.severity}** • ${x.title} • risco ${x.risk_score}/100 • ${x.status}`).join('\n'));
      }
      if (interaction.commandName === 'mod') {
        if (!hasCapability(interaction.member,cfg,'moderation.execute')) return interaction.editReply('Autorização insuficiente.');
        return interaction.editReply(`**Moderação**\nPrefixos disponíveis: \`${ENV.PREFIX}ban\`, \`${ENV.PREFIX}kick\`, \`${ENV.PREFIX}timeout\`, \`${ENV.PREFIX}clear\`, \`${ENV.PREFIX}lock\` e \`${ENV.PREFIX}unlock\`. Todas as ações passam por hierarquia/permissões e cases.`);
      }
      return interaction.editReply('Comando não reconhecido.');
    }

    if (interaction.isButton() && interaction.customId.startsWith('help:')) {
      await interaction.deferUpdate(); if(!isHelpAdmin(interaction.member)) return interaction.followUp({content:'Ajuda administrativa restrita.',ephemeral:true});
      const page=interaction.customId.split(':')[1]; return interaction.editReply({content:NORMAL_HELP_PAGES[page]||NORMAL_HELP_PAGES.home,components:normalHelpComponents()});
    }
    if (interaction.isButton() && interaction.customId.startsWith('devhelp:')) {
      await interaction.deferUpdate(); if(!isFrioDeveloper(interaction.user.id)) return interaction.followUp({content:'Manual DEV exclusivo.',ephemeral:true});
      const page=interaction.customId.split(':')[1];
      if(page==='panel') return interaction.editReply({content:'**FRIO SECURITY • DEV CENTER**\nDiagnóstico, call, performance e configuração técnica.',components:devPanel()});
      return interaction.editReply({content:DEV_HELP_PAGES[page]||DEV_HELP_PAGES.home,components:devHelpComponents()});
    }
    if (interaction.isStringSelectMenu() && interaction.customId==='central:category') {
      await interaction.deferReply({ephemeral:true}); const cfg=await getGuildConfig(interaction.guildId);
      if(!hasCapability(interaction.member,cfg,'security.configure')) return interaction.editReply('Autorização insuficiente.');
      const v=interaction.values[0]; const label=CENTRAL_CATEGORIES.find(x=>x[0]===v)?.[1]||v;
      const descriptions={protection:'Presets, autonomia e resposta proporcional.',raid:'Join velocity, janela, threshold e resposta.',nuke:'Ações destrutivas correlacionadas por executor/janela.',automod:'Links, invites, flood, menções e conteúdo.',bots:'Bot Gate, bots confiáveis e escalada de permissão.',staff:'Behavior Profile, privilege drift e Staff Integrity.',monitor:'Watchlist com nível, duração, gatilhos e sem punição por padrão.',roles:'Security Admin/Staff, Moderator e Auditor. Bootstrap: owner/dev.',logs:'Roteamento por família: segurança, moderação, mensagens, incidentes, voz e sistema.',audit:'Timeline, executor quando disponível, before/after, risco, decisão e resultado.',voice:'Logs de estado de voz; nunca grava ou transcreve áudio.',usage:'Comandos, decisões, flows, erros, latência, RAM e filas.',mind:'Sensibilidade, confiança, explicação, Shadow, Forecast e Learning.',language:'Frases, gírias, contexto e configuração conversacional.',responses:'AutoResponse por padrões, escopo e cooldown.',flows:'Trigger → Conditions → Actions, com simulation antes de active.',shadow:'Snapshots e divergências estruturais.',recovery:'Plano de recuperação e aprovação.',incidents:'Centro de incidentes e replay.',assets:'Cargos/canais/webhooks críticos.',trust:'Capacidades granulares, não whitelist total.',maintenance:'Janelas de mudança sem desligar auditoria.',moderation:'Ban/kick/timeout/warn/cases/locks.',attachments:'Fotos/arquivos para identidade, respostas ou evidências; nunca executados.',performance:'Orçamento 300 MB e modos NORMAL/PRESSURE/DEGRADED/CRITICAL.',general:'Prefixos, retenção, defaults e comportamento geral.',diagnostic:'Permissões, intents, DB, gateway, filas e memória.',advanced:'Policy Engine, Circuit Breaker, Sandbox e recursos avançados.'};
      return interaction.editReply(`**${label}**\n${descriptions[v]||'Configuração avançada.'}\n\nUse frases com o Frio ou a busca da Central para configurar. Mudanças críticas exigem confirmação e são auditadas.`);
    }

    if (interaction.isModalSubmit() && interaction.customId==='central:search:modal') {
      await interaction.deferReply({ephemeral:true}); const q=fuzzyNormalize(interaction.fields.getTextInputValue('query'));
      const hits=CENTRAL_CATEGORIES.filter(([,l])=>fuzzyNormalize(l).includes(q)||q.includes(fuzzyNormalize(l))).slice(0,10);
      return interaction.editReply(hits.length?`**Resultados:**\n${hits.map(x=>`• ${x[1]} — abra pela Central`).join('\n')}`:'Não encontrei essa função. Tente termos como logs, cargos, raid, nuke, mind, flow, shadow, recovery ou call.');
    }

    if (interaction.isStringSelectMenu() && interaction.customId==='logs:category') {
      await interaction.deferReply({ephemeral:true}); const cfg=await getGuildConfig(interaction.guildId);
      if(!hasCapability(interaction.member,cfg,'security.configure')) return interaction.editReply('Autorização insuficiente para configurar logs.');
      const cat=interaction.values[0]; return interaction.editReply({content:`**Logs • ${LOG_CATEGORY_LABELS[cat]||cat}**\nEscolha exatamente o evento que deseja configurar.`,components:logEventsRows(cat,cfg)});
    }
    if (interaction.isStringSelectMenu() && interaction.customId.startsWith('logs:event:')) {
      await interaction.deferReply({ephemeral:true}); const cfg=await getGuildConfig(interaction.guildId);
      if(!hasCapability(interaction.member,cfg,'security.configure')) return interaction.editReply('Autorização insuficiente.');
      return interaction.editReply(logEventPanel(interaction.values[0],cfg));
    }
    if (interaction.isChannelSelectMenu() && interaction.customId.startsWith('logs:channel:')) {
      await interaction.deferReply({ephemeral:true}); const cfg=await getGuildConfig(interaction.guildId);
      if(!hasCapability(interaction.member,cfg,'security.configure')) return interaction.editReply('Autorização insuficiente.');
      const key=interaction.customId.split(':')[2], ch=interaction.values[0]; const next=structuredClone(cfg); next.logs.events??={}; next.logs.events[key]={...getLogRule(next,key),channelId:ch};
      await saveLogConfig(interaction.guildId,next,interaction.user.id,key,{channelId:ch}); return interaction.editReply(logEventPanel(key,next));
    }

    if (interaction.isButton()) {
      await interaction.deferReply({ ephemeral: true });
      const cfg = await getGuildConfig(interaction.guildId);
      const [root, action, value] = interaction.customId.split(':');

      if(root==='logs'){
        if(!hasCapability(interaction.member,cfg,'security.configure')) return interaction.editReply('Autorização insuficiente para configurar logs.');
        if(action==='home') return interaction.editReply({content:logsHomeText(cfg),components:logCategoryRows()});
        if(action==='back') return interaction.editReply({content:`**Logs • ${LOG_CATEGORY_LABELS[value]||value}**\nEscolha o evento que deseja configurar.`,components:logEventsRows(value,cfg)});
        const key=value; if(!LOG_EVENT_CATALOG.some(x=>x[0]===key)) return interaction.editReply('Evento de log inválido.');
        const next=structuredClone(cfg); next.logs.events??={}; const current=getLogRule(next,key);
        if(action==='toggle') next.logs.events[key]={...current,enabled:!current.enabled};
        if(action==='inherit') next.logs.events[key]={...current,channelId:null};
        if(action==='detail'){ const levels=['compact','full','technical']; const i=levels.indexOf(current.detail); next.logs.events[key]={...current,detail:levels[(i+1)%levels.length]}; }
        await saveLogConfig(interaction.guildId,next,interaction.user.id,key,{action}); return interaction.editReply(logEventPanel(key,next));
      }

      if(root==='central'){
        if(!hasCapability(interaction.member,cfg,'security.configure')) return interaction.editReply('Autorização insuficiente.');
        if(action==='search'){
          const modal=new ModalBuilder().setCustomId('central:search:modal').setTitle('Pesquisar na Central');
          const input=new TextInputBuilder().setCustomId('query').setLabel('Função, cargo, log ou proteção').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(100);
          // deferReply já ocorreu; modal precisa ser aberto antes de defer. Orienta busca textual como fallback seguro.
          return interaction.editReply('Digite na conversa: **Frio, onde configuro <função>?** ou use o menu da Central. A busca por modal será usada quando a interação não estiver previamente reconhecida.');
        }
        if(action==='roles') return interaction.editReply('**Cargos**\nBootstrap: somente owner ou developer autorizado define os primeiros cargos. Depois: Security Admin, Security Staff, Moderator e Auditor com capacidades granulares.');
        if(action==='logs') return interaction.editReply({content:logsHomeText(cfg),components:logCategoryRows()});
        if(action==='help') return interaction.editReply('**Como funciona**\nCentral, frases e prefixos usam a mesma configuração canônica. Mudança crítica → preview → confirmação → revalidação → Brake → persistência → verify → audit.');
      }
      if(root==='dev'){
        if(!isFrioDeveloper(interaction.user.id)) return interaction.editReply('Acesso DEV negado.');
        if(action==='call') return interaction.editReply(devCallPanel(interaction.guild));
        if(action==='diagnostic') return interaction.editReply(`**Diagnóstico**\nGateway ${client.ws.status} • Ping ${client.ws.ping}ms • RAM ${rssMB()}/${MEMORY_BUDGET_MB} MB • Modo ${memoryMode()} • Queue ${queue.length} • DB ${db?'configurado':'offline'} • Janitor ${health.cacheJanitor.lastRemoved} removidos (total ${health.cacheJanitor.removed})`);
        if(action==='performance') return interaction.editReply(`**Performance**\nRSS ${rssMB()} MB • orçamento ${MEMORY_BUDGET_MB} MB • modo ${memoryMode()} • eventos ${health.events} • descartados ${health.dropped} • Janitor ${health.cacheJanitor.runs} ciclos / ${health.cacheJanitor.removed} removidos`);
        if(action==='config') return interaction.editReply(`**Config DEV**\nPrefixo padrão: ${ENV.PREFIX} • guilds: ${client.guilds.cache.size}. Use /central para configuração por servidor.`);
        if(action==='close') return interaction.editReply({content:'DEV Center fechado.',components:[]});
      }
      if(root==='devcall'){
        if(!isFrioDeveloper(interaction.user.id)) return interaction.editReply('Acesso DEV negado.');
        if(action==='join'){
          const member=await interaction.guild.members.fetch(interaction.user.id).catch(()=>null); const channel=member?.voice?.channel;
          if(!channel) return interaction.editReply('Você não está em uma call. Entre em um canal de voz e tente novamente.');
          const me=interaction.guild.members.me; const perms=channel.permissionsFor(me);
          if(!perms?.has(PermissionsBitField.Flags.ViewChannel)||!perms?.has(PermissionsBitField.Flags.Connect)) return interaction.editReply('Não tenho permissão para visualizar/conectar nessa call.');
          const old=getVoiceConnection(interaction.guildId); if(old) old.destroy();
          joinVoiceChannel({channelId:channel.id,guildId:interaction.guildId,adapterCreator:interaction.guild.voiceAdapterCreator,selfDeaf:true,selfMute:true});
          await auditControl(interaction.guildId,interaction.user.id,'DEV_CALL_JOIN',{channelId:channel.id});
          return interaction.editReply(devCallPanel(interaction.guild));
        }
        if(action==='leave'){
          const conn=getVoiceConnection(interaction.guildId); if(!conn) return interaction.editReply('Não estou conectado a nenhuma call.');
          const channelId=conn.joinConfig.channelId; conn.destroy(); await auditControl(interaction.guildId,interaction.user.id,'DEV_CALL_LEAVE',{channelId});
          return interaction.editReply(devCallPanel(interaction.guild));
        }
        if(action==='refresh') return interaction.editReply(devCallPanel(interaction.guild));
        if(action==='close') return interaction.editReply({content:'DEV Call fechado.',components:[]});
      }

      if (root === 'confirm' && action === 'watch') {
        if (!hasCapability(interaction.member, cfg, 'security.configure')) return interaction.editReply('Autorização insuficiente.');
        const pending = memory.conversation.get(`${interaction.guildId}:${interaction.user.id}:pending`);
        if (!pending || pending.action !== 'WATCH_MEMBER' || pending.targetId !== value) return interaction.editReply('Essa confirmação expirou ou não corresponde à solicitação atual.');
        // Revalida antes de aplicar.
        const target = await interaction.guild.members.fetch(value).catch(() => null);
        if (!target) return interaction.editReply('O membro não está mais disponível no servidor.');
        const next = structuredClone(cfg);
        next.watchlist[value] = { level: 'reinforced', punish: false, addedBy: interaction.user.id, addedAt: new Date().toISOString() };
        await dbUpsert('guild_configs', { guild_id: interaction.guildId, config: next }, 'guild_id');
        memory.guildConfig.set(interaction.guildId, next);
        memory.conversation.delete(`${interaction.guildId}:${interaction.user.id}:pending`);
        return interaction.editReply(`<@${value}> agora está em **monitoramento reforçado**. Nenhuma punição automática foi habilitada.`);
      }

      if (root === 'cancel') return interaction.editReply('Operação cancelada.');
      if (root === 'security') {
        if (!hasCapability(interaction.member, cfg, action === 'logs' ? 'audit.view' : 'security.configure')) return interaction.editReply('Autorização insuficiente.');
        if (action === 'protection') return interaction.editReply({content:'**Proteção**\nPreset atual: **'+cfg.mode+'** • Autonomia: **'+cfg.autonomy+'**\nAnti-Nuke: '+(cfg.antiNuke?.enabled?'ON':'OFF')+' • Anti-Raid: '+(cfg.raid?.enabled?'ON':'OFF')+'\nUse linguagem natural para alterar com prévia: `Frio, segurança forte`.',components:[]});
        if (action === 'monitor') return interaction.editReply({content:'**Staff Integrity / Watchlist**\nDiga `Frio, monitora @membro` para gerar prévia e confirmação. Monitoramento observa somente atividade disponível ao bot no servidor.',components:[]});
        if (action === 'mind') return interaction.editReply({content:'**Frio Mind**\nCortex: '+(cfg.mind?.enabled?'ON':'OFF')+' • Shadow: '+(cfg.mind?.shadow?'ON':'OFF')+' • Forecast: '+(cfg.mind?.forecast?'ON':'OFF')+' • Learning: '+(cfg.mind?.learning?'ON':'OFF')+'\n'+await explainGuild(interaction.guildId),components:[]});
        if (action === 'responses') return interaction.editReply({content:'**Respostas**\nAutonomia: **'+cfg.autonomy+'** • Emergency Ban: **'+(cfg.emergencyBan?'ON':'OFF')+'**\nToda ação crítica passa por autorização/política, Brake, execução, verificação e auditoria.',components:[]});
        if (action === 'logs') return interaction.editReply({content:logsHomeText(cfg),components:logCategoryRows()});
        if (action === 'advanced') { const diff=await shadowDiff(interaction.guild); return interaction.editReply({content:'**Avançado**\nFlows ativos: '+(await getFlows(interaction.guildId)).length+' • Assets protegidos: '+(await getAssets(interaction.guildId)).length+' • Shadow: '+(diff.available?`${diff.changes.length} divergência(s)`:'sem snapshot')+'\nUse `/info` para diagnóstico rápido.',components:[]}); }
      }
      return interaction.editReply('Ação não reconhecida.');
    }
  } catch (e) {
    health.interactionErrors++;
    console.error('[INTERACTION]', e);
    if (interaction.deferred || interaction.replied) interaction.editReply('Ocorreu um erro ao processar a operação.').catch(() => {});
    else interaction.reply({ content: 'Ocorreu um erro ao processar a operação.', ephemeral: true }).catch(() => {});
  }
});

// =============================================================================
// 22. PREFIX ROUTER — poucos aliases, mesmo Action Engine
// =============================================================================

client.on(Events.MessageCreate, async message => {
  if (!message.guild || message.author.bot) return;
  if(!await licenseGate.enabled(message.guild.id))return;
  const exact=(message.content||'').trim().toLowerCase();
  if(['+central','.central','!central','?central'].includes(exact)) return openCentralMessage(message);
  if(['+dev','.dev','!dev','?dev'].includes(exact)) return openDevMessage(message);
  if(['+call','.call','!call','?call'].includes(exact)) return openDevCallMessage(message);
  // DEV GLOBAL LOGS: +devlogs/.devlogs/!devlogs/?devlogs [aqui|off|status]
  const devLogMatch=(message.content||'').trim().match(/^[+.?!]devlogs(?:\s+(.*))?$/i);
  if(devLogMatch){
    if(!isFrioDeveloper(message.author.id)) return message.reply('Este comando é exclusivo dos developers oficiais do Frio Security.');
    const sub=(devLogMatch[1]||'status').trim().toLowerCase();
    if(['aqui','here','set'].includes(sub)){
      if(!message.channel?.isTextBased()) return message.reply('Use este comando em um canal de texto.');
      await setDevGlobalLogConfig({enabled:true,channelId:message.channel.id,guildId:message.guild.id},message.author.id);
      await auditControl(message.guild.id,message.author.id,'DEV_GLOBAL_LOGS_SET',{channelId:message.channel.id});
      return message.reply(`DEV Global Logs ativado. Alertas operacionais críticos sem dados pessoais serão encaminhados para ${message.channel}.`);
    }
    if(['off','desligar','disable'].includes(sub)){
      await setDevGlobalLogConfig({enabled:false,channelId:null,guildId:null},message.author.id);
      await auditControl(message.guild.id,message.author.id,'DEV_GLOBAL_LOGS_DISABLED',{});
      return message.reply('DEV Global Logs desativado.');
    }
    const g=await getDevGlobalLogConfig(true);
    return message.reply(g?.enabled?`DEV Global Logs: **ON** • canal <#${g.channelId}> • guild \`${g.guildId||'?' }\``:'DEV Global Logs: **OFF**. Use `.devlogs aqui` no canal central desejado.');
  }
  // .logs server ID — relatório HTML completo de uma guild. Exclusivo DEV.
  const serverLogsMatch=(message.content||'').trim().match(/^[+.?!]logs\s+server\s+(\d{15,22})\s*$/i);
  if(serverLogsMatch) return sendServerLogReport(message,serverLogsMatch[1]);
  // .logs/+logs/!logs/?logs @usuario — relatório HTML. DEV = global; owner/admin = guild atual.
  const logsMatch=(message.content||'').trim().match(/^[+.?!]logs\b/i);
  if(logsMatch && message.mentions.users.first()) return sendUserLogReport(message,message.mentions.users.first());
  const cfg = await getGuildConfig(message.guild.id);
  if (!cfg.prefixEnabled || !message.content.startsWith(ENV.PREFIX)) return;
  const [raw, ...args] = message.content.slice(ENV.PREFIX.length).trim().split(/\s+/);
  const cmd = raw?.toLowerCase();
  const aliases = { expulsar:'kick', castigo:'timeout', security:'seguranca', ajuda:'help', informacao:'info', informações:'info', incidente:'incident', auditoria:'audit' };
  const action = aliases[cmd] || cmd;

  if (['status','seguranca','info','ping','ram','uptime'].includes(action)) {
    const p = memory.risk.get(`${message.guild.id}:pulse`) || { score: 0, state: 'STABLE' };
    return message.reply(`Frio Mind: **online** • ${p.state} • ${p.score}/100 • ping ${client.ws.ping}ms • RAM ${rssMB()}/${MEMORY_BUDGET_MB}MB • uptime ${Math.floor((now()-health.startedAt)/60000)}min`).catch(() => {});
  }
  if(action==='help') { if(!isHelpAdmin(message.member)) return message.reply('A ajuda administrativa é restrita a developers, dono do servidor e administradores.'); return message.reply({content:NORMAL_HELP_PAGES.home,components:normalHelpComponents()}); }
  if(action==='user') { const u=message.mentions.users.first()||message.author; return message.reply(`Usuário: ${u.tag} • ID: ${u.id}`); }
  if(action==='server') return message.reply(`Servidor: **${message.guild.name}** • ID: ${message.guild.id} • membros: ${message.guild.memberCount} • ícone: ${message.guild.iconURL({size:1024})||'sem ícone'}`);
  if(action==='bot') return message.reply(`Frio Security • ${client.user.tag} • ${client.guilds.cache.size} guild(s) • ping ${client.ws.ping}ms • RAM ${rssMB()}/${MEMORY_BUDGET_MB}MB`);
  if(action==='snapshot') { if(!hasCapability(message.member,cfg,'security.configure')) return message.reply('Autorização insuficiente.'); await createSnapshot(message.guild,'prefix',message.author.id); return message.reply('Snapshot Shadow criado e auditado.'); }
  if(action==='shadow') { if(!hasCapability(message.member,cfg,'audit.view')) return message.reply('Autorização insuficiente.'); const d=await shadowDiff(message.guild); return message.reply(d.available?`Shadow: **${d.changes.length}** divergência(s).`:'Ainda não existe snapshot Shadow.'); }
  if(action==='incident'||action==='audit'||action==='logs') { if(!hasCapability(message.member,cfg,'audit.view')) return message.reply('Autorização insuficiente.'); const rows=await selectRows('incidents',message.guild.id,q=>q.order('created_at',{ascending:false}).limit(5)); return message.reply(rows.length?rows.map(x=>`• ${x.severity} • ${x.title} • ${x.status}`).join('\n'):'Nenhum incidente recente.'); }
  if (action === 'watch') {
    if (!hasCapability(message.member, cfg, 'security.configure')) return;
    const target = message.mentions.members.first();
    if (!target) return message.reply(`Uso: ${ENV.PREFIX}watch @membro`).catch(() => {});
    return message.reply(`Use \`/seguranca\` ou diga **Frio, monitora ${target}** para receber a prévia e confirmação.`).catch(() => {});
  }
  if (['ban','kick','timeout','lock','unlock','lockall','unlockall','clear','nick'].includes(action)) {
    if (!hasCapability(message.member, cfg, 'moderation.execute')) return message.reply('Autorização insuficiente.').catch(() => {});
    const reason = args.slice(1).join(' ').slice(0,400) || `Frio Security • ${message.author.id}`;
    if (action === 'ban' || action === 'kick' || action === 'timeout') {
      const target = message.mentions.members.first();
      if (!target) return message.reply(`Uso: ${ENV.PREFIX}${action} @membro ${action==='timeout'?'10m ':''}[motivo]`).catch(() => {});
      if (action === 'ban') { if (!target.bannable) return message.reply('Não consigo banir esse membro por hierarquia/permissões.'); await target.ban({reason}); }
      if (action === 'kick') { if (!target.kickable) return message.reply('Não consigo expulsar esse membro por hierarquia/permissões.'); await target.kick(reason); }
      if (action === 'timeout') { if (!target.moderatable) return message.reply('Não consigo aplicar timeout nesse membro.'); const ms=extractDurationMs(args.join(' '))||10*60_000; await target.timeout(ms,reason); }
      await dbInsert('moderation_cases',{guild_id:message.guild.id,action,target_id:target.id,moderator_id:message.author.id,reason,metadata:{source:'prefix'}});
      return message.reply(`Ação **${action}** executada e auditada.`).catch(()=>{});
    }
    if(action==='nick') { const target=message.mentions.members.first(); const name=args.slice(1).join(' ').trim(); if(!target||!name) return message.reply(`Uso: ${ENV.PREFIX}nick @membro novo nome`); if(!target.manageable) return message.reply('Não consigo alterar o apelido desse membro por hierarquia/permissões.'); await target.setNickname(name.slice(0,32),reason); await dbInsert('moderation_cases',{guild_id:message.guild.id,action:'nick',target_id:target.id,moderator_id:message.author.id,reason,metadata:{nickname:name.slice(0,32),source:'prefix'}}); return message.reply(`Apelido de ${target} atualizado e auditado.`); }
    if (action === 'lock' || action === 'unlock') {
      const deny=action==='lock'; await message.channel.permissionOverwrites.edit(message.guild.roles.everyone,{SendMessages:deny?false:null},{reason});
      return message.reply(deny?'Canal bloqueado.':'Canal desbloqueado.').catch(()=>{});
    }
    if (action === 'clear') {
      const n=clamp(Number(args[0])||10,1,100); if (!message.channel.bulkDelete) return message.reply('Este canal não suporta limpeza em massa.');
      const deleted=await message.channel.bulkDelete(n,true); return message.reply(`Removi **${deleted.size}** mensagem(ns) que o Discord permitiu apagar.`).then(x=>setTimeout(()=>x.delete().catch(()=>{}),2500)).catch(()=>{});
    }
    if (action === 'lockall' || action === 'unlockall') {
      if (message.guild.ownerId !== message.author.id && !isFrioDeveloper(message.author.id)) return message.reply('Por segurança, lockall/unlockall por prefixo exige o dono do servidor ou um desenvolvedor oficial autorizado.');
      const deny=action==='lockall'; let changed=0;
      for (const ch of message.guild.channels.cache.values()) if (ch.isTextBased?.() && ch.permissionOverwrites) { try { await ch.permissionOverwrites.edit(message.guild.roles.everyone,{SendMessages:deny?false:null},{reason}); changed++; } catch {} }
      return message.reply(`${deny?'Lockdown':'Unlock'} aplicado em **${changed}** canal(is).`).catch(()=>{});
    }
  }
});



// =============================================================================
// 24. FRIO MIND FULL CORE v3 — conversational reasoning + bounded 240 MB runtime
// =============================================================================

const MEMORY_BUDGET_MB = Number(process.env.MEMORY_BUDGET_MB || 300);
const MEMORY_PRESSURE_MB = Math.min(MEMORY_BUDGET_MB-65,235);
const MEMORY_DEGRADED_MB = Math.min(MEMORY_BUDGET_MB-40,260);
const MEMORY_CRITICAL_MB = Math.min(MEMORY_BUDGET_MB-18,282);
const MIND_SESSION_TTL = 10 * 60_000;
const mindSessions = new TTLMap(1200, MIND_SESSION_TTL);
const rateBuckets = new TTLMap(5000, 60_000);
const cooldowns = new TTLMap(5000, 60_000);

function rssMB(){ return Math.round(process.memoryUsage().rss / 1024 / 1024); }
function memoryMode(){ const r=rssMB(); return r>=MEMORY_CRITICAL_MB?'CRITICAL':r>=MEMORY_DEGRADED_MB?'DEGRADED':r>=MEMORY_PRESSURE_MB?'PRESSURE':'NORMAL'; }

// Cache Janitor: remove referências expiradas em ciclos curtos e faz poda adaptativa sob pressão.
const CACHE_JANITOR_FAST_MS = Math.max(5_000, Number(process.env.CACHE_JANITOR_FAST_MS || 15_000));
const CACHE_JANITOR_HEAVY_MS = Math.max(30_000, Number(process.env.CACHE_JANITOR_HEAVY_MS || 120_000));
let lastHeavyJanitorAt = 0;
function trimTTLMap(store, maxSize){
  let removed=0;
  while(store?.map?.size > maxSize){ const k=store.map.keys().next().value; store.map.delete(k); removed++; }
  return removed;
}
function runCacheJanitor(forceHeavy=false){
  const mode=memoryMode(); let removed=0;
  const stores=[...Object.values(memory), mindSessions, rateBuckets, cooldowns];
  for(const store of stores) removed += Number(store?.sweep?.() || 0);
  const heavy = forceHeavy || mode!=='NORMAL' || (Date.now()-lastHeavyJanitorAt>=CACHE_JANITOR_HEAVY_MS);
  if(heavy){
    lastHeavyJanitorAt=Date.now(); health.cacheJanitor.aggressiveRuns++;
    // Sob pressão, preserve Eyes/Reflex e descarte primeiro contexto reconstruível.
    const factor=mode==='CRITICAL'?.25:mode==='DEGRADED'?.45:mode==='PRESSURE'?.7:1;
    removed += trimTTLMap(memory.conversation, Math.max(100, Math.floor(memory.conversation.max*factor)));
    removed += trimTTLMap(memory.baseline, Math.max(200, Math.floor(memory.baseline.max*factor)));
    removed += trimTTLMap(memory.vocabulary, Math.max(100, Math.floor(memory.vocabulary.max*factor)));
    removed += trimTTLMap(memory.flows, Math.max(100, Math.floor(memory.flows.max*factor)));
    removed += trimTTLMap(memory.assets, Math.max(100, Math.floor(memory.assets.max*factor)));
    removed += trimTTLMap(memory.snapshots, Math.max(50, Math.floor(memory.snapshots.max*factor)));
    removed += trimTTLMap(mindSessions, Math.max(150, Math.floor(mindSessions.max*factor)));
    if(mode==='DEGRADED'||mode==='CRITICAL'){
      removed += trimTTLMap(memory.risk, mode==='CRITICAL'?600:1200);
      removed += trimTTLMap(memory.chains, mode==='CRITICAL'?500:1200);
    }
  }
  health.cacheJanitor.runs++; health.cacheJanitor.removed+=removed; health.cacheJanitor.lastRemoved=removed;
  health.cacheJanitor.lastRunAt=new Date().toISOString(); health.cacheJanitor.lastMode=mode;
  return {removed,mode,heavy};
}
setInterval(()=>runCacheJanitor(false), CACHE_JANITOR_FAST_MS).unref();

function boundedPush(arr, value, max=30){ arr.push(value); if(arr.length>max) arr.splice(0,arr.length-max); return arr; }
function sessionKey(g,u){ return `${g}:${u}`; }
function getMindSession(g,u){ return mindSessions.get(sessionKey(g,u)) || {history:[],pending:null,lastEntity:null,lastIntent:null}; }
function saveMindSession(g,u,s){ s.history=(s.history||[]).slice(-8); mindSessions.set(sessionKey(g,u),s); }

const CAPABILITY_MAP = Object.freeze({
  VIEW_SECURITY:'security.view', CONFIG_SECURITY:'security.configure', VIEW_AUDIT:'audit.view',
  MODERATE:'moderation.execute', MANAGE_WATCH:'watch.manage', MANAGE_FLOW:'flow.manage',
  MANAGE_TRUST:'trust.manage', MANAGE_RECOVERY:'recovery.manage', MANAGE_AUTORESPONSE:'autoresponse.manage'
});

const SLANG = Object.freeze({
  'fica de olho':'watch','fica d olho':'watch','vigia':'watch','observa':'watch','monitora':'watch','monitorar':'watch',
  'manda de vala':'ban','manda ele de vala':'ban','bane':'ban','bana':'ban','kika':'kick','kicka':'kick','expulsa':'kick',
  'muta':'timeout','castiga':'timeout','geladeira':'timeout','trava':'lock','destrava':'unlock','ta seguro':'security_status',
  'tá seguro':'security_status','ta tudo seguro':'security_status','como ta a seguranca':'security_status','pq':'why','por que':'why','porque':'why',
  'oque aconteceu':'incident_explain','o que aconteceu':'incident_explain','fica esperto':'watch','fica esperto com':'watch','olha esse cara':'watch',
  'bota em observacao':'watch','coloca em observacao':'watch','para de vigiar':'unwatch','tira da observacao':'unwatch',
  'protege forte':'security_max','modo maximo':'security_max','modo forte':'security_max','modo normal':'security_balanced','modo equilibrado':'security_balanced',
  'abre a central':'open_central','abrir central':'open_central','painel de seguranca':'open_central','como configuro':'find_config','onde configuro':'find_config',
  'faz backup':'snapshot','salva tudo':'snapshot','salva o estado':'snapshot','me explica':'why','qual foi sua ultima acao':'last_action',
  'quem apagou':'audit_who','quem baniu':'audit_who','quem deu adm':'audit_who','teve raid':'raid_status','teve nuke':'nuke_status'
});

function fuzzyNormalize(input=''){
  let t=normalizeText(input).replace(/(.)\1{3,}/g,'$1$1');
  for(const [k,v] of Object.entries(SLANG)) t=t.replaceAll(k,v);
  return t.replace(/\s+/g,' ').trim();
}
function extractDurationMs(text=''){
  const m=text.match(/(\d+)\s*(s|seg|m|min|h|hora|d|dia)s?\b/i); if(!m) return null;
  const n=Number(m[1]); const f={s:1000,seg:1000,m:60000,min:60000,h:3600000,hora:3600000,d:86400000,dia:86400000}[m[2].toLowerCase()];
  return Math.min(n*f,28*86400000);
}

// Personality Engine — Frio: frio, comediante e sarcástico quando o contexto permite.
// Segurança sempre vence a zoeira: DANGER/CRITICAL => resposta objetiva e sem palavrão.
const FRIO_PERSONALITY = Object.freeze({
  name:'Frio', humorChance:.34, emojiChance:.20, slangChance:.38, mildSwearChance:.10,
  emojis:['😭','👀','❄️','KKKK'],
  casualOpeners:['Suave.','Tô de olho.','Relaxa aí.','Pode deixar.'],
  seriousOpeners:['Entendido.','Certo.','Analisando com prioridade.']
});
function currentPulse(guildId){ return memory.risk.get(`${guildId}:pulse`)||{score:0,state:'STABLE'}; }
function detectConversationTone(text='', guildId){
  const p=currentPulse(guildId); const state=String(p.state||'STABLE').toUpperCase();
  if(['CRITICAL','DANGER','HIGH'].includes(state)||Number(p.score||0)>=75) return 'CRITICAL';
  if(['SUSPICIOUS','UNSTABLE'].includes(state)||Number(p.score||0)>=45) return 'SERIOUS';
  const t=normalizeText(text);
  if(/\b(raid|nuke|apag|delet|banindo|invad|hack|destru|socorro|urgente|critico|crítico)\b/.test(t)) return 'SERIOUS';
  if(/\b(kk+|kkkk|mano|mlk|mn|pow|po|suave|vivo|lerdo|doido|porra|carai|krl|fdp)\b/.test(t)) return 'CASUAL';
  return 'NEUTRAL';
}
function deterministicPick(seed, arr){ let h=0; for(const c of String(seed)) h=(h*31+c.charCodeAt(0))>>>0; return arr[h%arr.length]; }
function personalityChance(seed, chance){ let h=2166136261; for(const c of String(seed)) h=Math.imul(h^c.charCodeAt(0),16777619)>>>0; return (h%1000)/1000<chance; }
function frioStyle(message, text, {forceSerious=false}={}){
  const tone=forceSerious?'CRITICAL':detectConversationTone(message.content||'',message.guild?.id);
  if(tone==='CRITICAL'||tone==='SERIOUS') return text;
  const seed=`${message.id}:${message.author.id}:${text.length}`;
  let out=text;
  if(tone==='CASUAL'&&personalityChance(seed+'open',FRIO_PERSONALITY.slangChance)) out=`${deterministicPick(seed+'o',FRIO_PERSONALITY.casualOpeners)} ${out}`;
  if(tone==='CASUAL'&&personalityChance(seed+'humor',FRIO_PERSONALITY.humorChance)){
    const jokes=[' Sem inventar moda agora KKKK.',' Tô trabalhando, milagres acontecem.',' O cidadão que lute 😭',' E eu de olho nessa resenha 👀'];
    out+=deterministicPick(seed+'j',jokes);
  }
  if(tone==='CASUAL'&&personalityChance(seed+'swear',FRIO_PERSONALITY.mildSwearChance)) out+=deterministicPick(seed+'s',[' Aí é foda KKKK.',' Porra, aí tu me quebra 😭']);
  else if(personalityChance(seed+'emoji',FRIO_PERSONALITY.emojiChance)) out+=` ${deterministicPick(seed+'e',['👀','❄️','😭'])}`;
  return out;
}
function frioReply(message,text,opts){ return message.reply(frioStyle(message,text,opts)); }
function casualFrioReply(message){
  const t=normalizeText(message.content||''); const seed=message.id;
  if(/(ta vivo|tá vivo|esta vivo|vivo)/.test(t)) return frioReply(message,deterministicPick(seed,['Tô vivo. E ainda de olho nesse servidor.','Infelizmente pra quem quer fazer merda no servidor, tô vivo sim KKKK.']));
  if(/(lerdo|lento)/.test(t)) return frioReply(message,`Meu ping tá em ${client.ws.ping}ms e eu que sou lerdo? Aí complica KKKK.`);
  if(/(bom dia|boa tarde|boa noite|salve|eae|e ai|oi|ola)/.test(t)) return frioReply(message,deterministicPick(seed,['Salve. Tudo tranquilo por aqui.','Fala. Tô na área e de olho.','Opa. Frio online e sem incêndio por enquanto.']));
  if(/(obrigad|valeu|tmj)/.test(t)) return frioReply(message,deterministicPick(seed,['Tamo junto.','É nóis. Só não desmonta o servidor KKKK.','Disponha. Eu vigio, vocês tentam não fazer merda 😭']));
  if(/(quem e voce|quem é você|oq vc faz|o que vc faz)/.test(t)) return frioReply(message,'Sou o Frio Security. Observo o servidor, correlaciono eventos, registro auditoria, contenho ameaça e ajudo na recuperação quando dá ruim.');
  return frioReply(message,deterministicPick(seed,['Tô ouvindo. Manda aí.','Fala comigo.','Diz aí — só tenta não me passar uma missão em hieróglifo KKKK.']));
}

function inferConversationalIntent(text, message, session){
  const t=fuzzyNormalize(text); const target=message.mentions?.members?.first?.() || null;
  const rules=[
    ['WATCH_MEMBER',/\b(watch|observ|monitor)\b/],['UNWATCH_MEMBER',/\b(unwatch|para de (watch|observ|monitor))\b/],
    ['BAN_MEMBER',/\bban\b/],['KICK_MEMBER',/\bkick\b/],['TIMEOUT_MEMBER',/\btimeout\b/],
    ['LOCK_CHANNEL',/\block\b/],['UNLOCK_CHANNEL',/\bunlock\b/],['SECURITY_STATUS',/security_status|servidor.*segur/],
    ['EXPLAIN_RISK',/\bwhy\b.*(risco|perig|alert)|explica.*(risco|incident)/],
    ['SET_PRESET_MAX',/(seguranca|prote[cç][aã]o).*(max|forte|maxim)/],
    ['SET_PRESET_BALANCED',/(seguranca|prote[cç][aã]o).*(equilibr|normal)/],
    ['CREATE_AUTORESPONSE',/(quando .*pergunt|responde .*quando|auto.?respost)/],
    ['CREATE_FLOW',/(quando .* ent[aã]o|se .* acontecer|cria .*flux|flow)/],
    ['SHADOW_SNAPSHOT',/(snapshot|salva.*estado|backup.*agora|faz backup)/],['RECOVERY_STATUS',/(recovery|recupera[cç][aã]o|shadow)/],
    ['OPEN_CENTRAL',/(open_central|abre.*central|painel.*seguranca)/],['FIND_CONFIG',/(find_config|onde.*config|como.*config)/],
    ['INCIDENT_STATUS',/(incident_explain|incidente.*aberto|teve raid|raid_status|teve nuke|nuke_status)/],
    ['LAST_ACTION',/(last_action|ultima.*acao|última.*ação)/],['AUDIT_WHO',/(audit_who|quem.*(apag|ban|kick|adm|cargo|canal))/],
    ['SET_LOG_CHANNEL',/(logs?.*(no|na|em)|manda.*logs?.*(no|na|em))/],['SET_AUTONOMY_OBSERVE',/(so observa|só observa|nao pune|não pune)/],
    ['SET_AUTONOMY_ALERT',/(so avisa|só avisa|apenas alerta)/],['HELP_MIND',/(o que voce faz|oque voce faz|como voce funciona|ajuda.*frio)/]
  ];
  let hit=rules.find(([,r])=>r.test(t));
  let confidence=hit?0.86:0.25; if(hit&&target) confidence+=0.07;
  let autoResponse=null, flowDraft=null;
  const ar=t.match(/quando (?:alguem |alguém )?(?:perguntar|perguntarem|falar) [\"']?(.+?)[\"']? (?:responde|responda) [\"']?(.+)[\"']?$/i);
  if(ar){ hit=['CREATE_AUTORESPONSE',/.*/]; confidence=.94; autoResponse={patterns:[ar[1].trim()],response:ar[2].trim()}; }
  const fl=t.match(/(?:se|quando) (.+?) (?:entao|então) (alerta|avisa|loga|abre incidente|snapshot)/i);
  if(fl){ hit=['CREATE_FLOW',/.*/]; confidence=.9; flowDraft={conditionText:fl[1].trim(),actionText:fl[2].trim()}; }
  if(/\b(confirm|confirmar|isso|sim)\b/.test(t)&&session.pending) return {intent:'CONFIRM_PENDING',confidence:.98,target};
  if(/\b(cancel|cancela|nao|não)\b/.test(t)&&session.pending) return {intent:'CANCEL_PENDING',confidence:.95,target};
  return {intent:hit?.[0]||(t.length<=180?'CHITCHAT':'UNKNOWN'),confidence:Math.min(.99,hit?confidence:.80),target,durationMs:extractDurationMs(t),normalized:t,autoResponse,flowDraft};
}

function requiredCapability(intent){
  if(['BAN_MEMBER','KICK_MEMBER','TIMEOUT_MEMBER','LOCK_CHANNEL','UNLOCK_CHANNEL'].includes(intent)) return 'moderation.execute';
  if(['WATCH_MEMBER','UNWATCH_MEMBER'].includes(intent)) return 'security.configure';
  if(['SET_PRESET_MAX','SET_PRESET_BALANCED','CREATE_FLOW','CREATE_AUTORESPONSE','SHADOW_SNAPSHOT','SET_LOG_CHANNEL','SET_AUTONOMY_OBSERVE','SET_AUTONOMY_ALERT'].includes(intent)) return 'security.configure';
  return 'security.view';
}
function isCriticalIntent(intent){ return ['BAN_MEMBER','KICK_MEMBER','SET_PRESET_MAX','CREATE_FLOW','CREATE_AUTORESPONSE'].includes(intent); }
function actionPreview(parsed){
  const target=parsed.target?`<@${parsed.target.id}>`:'nenhum';
  return `**Frio Mind • Prévia**\nIntenção: **${parsed.intent}**\nAlvo: ${target}\nConfiança: **${Math.round(parsed.confidence*100)}%**\n${isCriticalIntent(parsed.intent)?'Esta alteração exige confirmação antes da execução.':'Vou revalidar autorização e estado antes de executar.'}`;
}

async function applyNaturalAction(message, parsed, cfg, session){
  if(parsed.intent==='CHITCHAT') return casualFrioReply(message);
  if(parsed.intent==='OPEN_CENTRAL') return openCentralMessage(message);
  if(parsed.intent==='FIND_CONFIG') return frioReply(message,'Você pode configurar pela **/central**, por prefixo ou falando comigo. Exemplos: `Frio, logs de ban no #canal`, `Frio, segurança forte`, `Frio, monitora @membro por 7 dias sem punir`.');
  if(parsed.intent==='HELP_MIND') return frioReply(message,'Eu observo eventos do servidor, correlaciono risco, mantenho Shadow/snapshots, Watchlist, Flows, AutoResponse e auditoria. Você pode perguntar status, pedir explicações ou configurar por frases. Ações críticas exigem autorização e confirmação.');
  if(parsed.intent==='LAST_ACTION') return frioReply(message,'Consulte `/incidente` ou `+audit` para a trilha recente. Eu não invento uma ação quando não há evidência persistida disponível.');
  if(parsed.intent==='AUDIT_WHO') return frioReply(message,'Posso investigar pelo Audit Log e incidentes, mas só atribuo autoria quando houver evidência suficiente. Use `/incidente` ou `+audit` para os registros recentes.');
  if(parsed.intent==='INCIDENT_STATUS'){ const rows=await selectRows('incidents',message.guild.id,q=>q.order('created_at',{ascending:false}).limit(3)); return frioReply(message,rows.length?`Incidentes recentes:\n${rows.map(x=>`• ${x.severity} • ${x.title} • risco ${x.risk_score}/100 • ${x.status}`).join('\n')}`:'Não encontrei incidentes recentes registrados.'); }
  if(parsed.intent==='SECURITY_STATUS'){
    const p=memory.risk.get(`${message.guild.id}:pulse`)||{score:0,state:'STABLE'}; const diff=await shadowDiff(message.guild);
    return frioReply(message,`**Frio Mind** • ${p.state} • risco ${p.score}/100 • RAM ${rssMB()}/${MEMORY_BUDGET_MB} MB • Shadow ${diff.available?`${diff.changes.length} divergência(s)`:'sem snapshot'}`);
  }
  if(parsed.intent==='EXPLAIN_RISK') return frioReply(message,await explainGuild(message.guild.id));
  if(parsed.intent==='RECOVERY_STATUS'){ const d=await shadowDiff(message.guild); return frioReply(message,d.available?`Shadow ativo. Detectei **${d.changes.length}** divergência(s) estruturais.`:'Ainda não existe snapshot Shadow para comparar.'); }
  if(parsed.confidence<.72) return frioReply(message,'Não tenho confiança suficiente para executar isso. Diga de outra forma ou mencione o alvo explicitamente.');
  const cap=requiredCapability(parsed.intent); if(!hasCapability(message.member,cfg,cap)) return frioReply(message,'Entendi a solicitação, mas seu cargo não possui autorização para essa capacidade.');
  if(['WATCH_MEMBER','UNWATCH_MEMBER','BAN_MEMBER','KICK_MEMBER','TIMEOUT_MEMBER'].includes(parsed.intent)&&!parsed.target) return frioReply(message,'Entendi a ação, mas não consegui identificar com segurança o membro. Mencione o alvo.');
  if(isCriticalIntent(parsed.intent)){
    session.pending={...parsed,createdAt:Date.now(),requesterId:message.author.id}; saveMindSession(message.guild.id,message.author.id,session);
    return frioReply(message,`${actionPreview(parsed)}\nResponda **confirmar** para continuar ou **cancelar**.`);
  }
  return executeNaturalAction(message,parsed,cfg);
}

async function executeNaturalAction(message, parsed, cfg){
  const guild=message.guild;
  if(parsed.intent==='WATCH_MEMBER'){
    const next=structuredClone(cfg); next.watchlist ||= {}; next.watchlist[parsed.target.id]={level:'reinforced',punish:false,addedBy:message.author.id,addedAt:new Date().toISOString()};
    await dbUpsert('guild_configs',{guild_id:guild.id,config:next},'guild_id'); memory.guildConfig.set(guild.id,next);
    await dbInsert('watchlist',{guild_id:guild.id,user_id:parsed.target.id,level:'reinforced',settings:{punish:false},reason:'Frio Mind',added_by:message.author.id}).catch(()=>{});
    return frioReply(message,`${parsed.target} entrou em **monitoramento reforçado**. Isso não habilita punição automática.`);
  }
  if(parsed.intent==='UNWATCH_MEMBER'){
    const next=structuredClone(cfg); if(next.watchlist) delete next.watchlist[parsed.target.id]; await dbUpsert('guild_configs',{guild_id:guild.id,config:next},'guild_id'); memory.guildConfig.set(guild.id,next);
    return frioReply(message,`${parsed.target} foi removido do monitoramento.`);
  }
  if(parsed.intent==='TIMEOUT_MEMBER'){
    const ms=parsed.durationMs||10*60_000; if(!parsed.target.moderatable) return frioReply(message,'Não consigo aplicar timeout nesse membro por hierarquia/permissões.');
    await parsed.target.timeout(ms,`Frio Mind • solicitado por ${message.author.id}`); return frioReply(message,`Timeout aplicado e auditável por **${Math.round(ms/60000)} min**.`);
  }
  if(parsed.intent==='BAN_MEMBER'){
    if(!parsed.target.bannable) return frioReply(message,'Não consigo banir esse membro por hierarquia/permissões.');
    await parsed.target.ban({reason:`Frio Mind • confirmado por ${message.author.id}`}); return frioReply(message,'Banimento confirmado e executado.',{forceSerious:true});
  }
  if(parsed.intent==='KICK_MEMBER'){
    if(!parsed.target.kickable) return frioReply(message,'Não consigo expulsar esse membro por hierarquia/permissões.');
    await parsed.target.kick(`Frio Mind • confirmado por ${message.author.id}`); return frioReply(message,'Expulsão confirmada e executada.',{forceSerious:true});
  }
  if(parsed.intent==='LOCK_CHANNEL'||parsed.intent==='UNLOCK_CHANNEL'){
    const deny=parsed.intent==='LOCK_CHANNEL'; await message.channel.permissionOverwrites.edit(guild.roles.everyone,{SendMessages:deny?false:null},{reason:`Frio Mind • ${message.author.id}`});
    return frioReply(message,deny?'Canal bloqueado.':'Bloqueio de envio removido.');
  }
  if(parsed.intent==='SET_PRESET_MAX'||parsed.intent==='SET_PRESET_BALANCED'){
    const next=structuredClone(cfg); next.mode=parsed.intent==='SET_PRESET_MAX'?'maximum':'balanced'; next.autonomy=parsed.intent==='SET_PRESET_MAX'?'protect':'alert';
    await dbUpsert('guild_configs',{guild_id:guild.id,config:next},'guild_id'); memory.guildConfig.set(guild.id,next); return frioReply(message,`Preset alterado para **${next.mode}**.`);
  }
  if(parsed.intent==='CREATE_AUTORESPONSE'){
    if(!parsed.autoResponse?.patterns?.length || !parsed.autoResponse?.response) return frioReply(message,'Entendi que você quer criar uma resposta, mas use: `Frio, quando perguntarem X responde Y`.');
    await dbInsert('autoresponses',{guild_id:guild.id,name:`Mind ${Date.now()}`,patterns:parsed.autoResponse.patterns,response:parsed.autoResponse.response,settings:{cooldownSeconds:30,source:'mind'},enabled:true,created_by:message.author.id});
    return frioReply(message,`AutoResponse criada para **${parsed.autoResponse.patterns[0]}**.`);
  }
  if(parsed.intent==='CREATE_FLOW'){
    if(!parsed.flowDraft) return frioReply(message,'Entendi que você quer um Flow, mas preciso do formato `Frio, se <condição> então <alerta|loga|abre incidente|snapshot>`.');
    const actionMap={'alerta':'log','avisa':'log','loga':'log','abre incidente':'incident','snapshot':'snapshot'};
    await dbInsert('security_flows',{guild_id:guild.id,name:`Flow Mind ${Date.now()}`,enabled:true,mode:'simulation',trigger:{type:'ANY'},conditions:{natural:parsed.flowDraft.conditionText},actions:[{type:actionMap[parsed.flowDraft.actionText]||'log'}],priority:100,created_by:message.author.id,updated_by:message.author.id});
    memory.flows.delete(guild.id); return frioReply(message,'Flow criado em **modo simulação**. Ative depois de revisar o comportamento no painel/SQL.');
  }
  if(parsed.intent==='SET_AUTONOMY_OBSERVE'||parsed.intent==='SET_AUTONOMY_ALERT'){
    const next=structuredClone(cfg); next.autonomy=parsed.intent==='SET_AUTONOMY_OBSERVE'?'observe':'alert'; await dbUpsert('guild_configs',{guild_id:guild.id,config:next},'guild_id'); memory.guildConfig.set(guild.id,next); return frioReply(message,`Autonomia alterada para **${next.autonomy}**.`);
  }
  if(parsed.intent==='SET_LOG_CHANNEL'){
    const ch=message.mentions.channels.first(); if(!ch) return frioReply(message,'Mencione o canal de logs, por exemplo: `Frio, logs no #security-logs`.');
    const next=structuredClone(cfg); next.logs.channelId=ch.id; await dbUpsert('guild_configs',{guild_id:guild.id,config:next},'guild_id'); memory.guildConfig.set(guild.id,next); return frioReply(message,`Canal principal de logs definido como ${ch}.`);
  }
  if(parsed.intent==='SHADOW_SNAPSHOT'){ await createSnapshot(guild,'manual',message.author.id); return frioReply(message,'Snapshot Shadow criado.'); }
  return frioReply(message,'A intenção foi entendida, mas esse executor ainda não possui uma ação segura vinculada.');
}

async function handleMindConversation(message){
  if(!message.guild||message.author.bot||!client.user) return;
  if(!await licenseGate.enabled(message.guild.id))return;
  const mentioned=message.mentions.users.has(client.user.id); const prefix=/^frio[,\s]/i.test(message.content||'');
  const s=getMindSession(message.guild.id,message.author.id);
  const continuation=s.pending && /^(confirm|confirmar|isso|sim|cancel|cancela|não|nao)\b/i.test((message.content||'').trim());
  if(!mentioned&&!prefix&&!continuation) return;
  const cfg=await getGuildConfig(message.guild.id); if(!cfg.mind?.enabled) return;
  const clean=(message.content||'').replace(new RegExp(`<@!?${client.user.id}>`,'g'),'').replace(/^frio[,\s]*/i,'').trim();
  const parsed=inferConversationalIntent(clean,message,s); boundedPush(s.history,{role:'user',text:clean.slice(0,300),ts:Date.now()},8);
  if(parsed.intent==='CANCEL_PENDING'){ s.pending=null; saveMindSession(message.guild.id,message.author.id,s); return frioReply(message,'Operação cancelada.'); }
  if(parsed.intent==='CONFIRM_PENDING'){
    const p=s.pending; if(!p||Date.now()-p.createdAt>120000){ s.pending=null; saveMindSession(message.guild.id,message.author.id,s); return frioReply(message,'A confirmação expirou. Faça a solicitação novamente.'); }
    const fresh=await getGuildConfig(message.guild.id); if(!hasCapability(message.member,fresh,requiredCapability(p.intent))){ s.pending=null; saveMindSession(message.guild.id,message.author.id,s); return frioReply(message,'Sua autorização mudou antes da execução. Operação interrompida.'); }
    if(p.target?.id) p.target=await message.guild.members.fetch(p.target.id).catch(()=>null);
    s.pending=null; saveMindSession(message.guild.id,message.author.id,s); return executeNaturalAction(message,p,fresh);
  }
  saveMindSession(message.guild.id,message.author.id,s); return applyNaturalAction(message,parsed,cfg,s);
}
client.on(Events.MessageCreate, m=>handleMindConversation(m).catch(e=>console.error('[MIND-CONVERSATION]',e.message)));

// Staff Integrity: perfil operacional compacto, sem inferir intenção pessoal.
async function updateBehaviorProfile(evt, risk){
  if(!evt.guildId||!evt.actorId||risk.score<15) return;
  const key=`${evt.guildId}:${evt.actorId}:behavior`; const p=memory.risk.get(key)||{events:0,critical:0,last:[],score:0};
  p.events++; if(risk.score>=70)p.critical++; p.score=Math.round(p.score*.8+risk.score*.2); boundedPush(p.last,{t:evt.type,r:risk.score,ts:evt.ts},12); memory.risk.set(key,p);
  if(p.events%10===0) dbUpsert('behavior_profiles',{guild_id:evt.guildId,user_id:evt.actorId,profile:p,updated_at:new Date().toISOString()},'guild_id,user_id').catch(()=>{});
}

// Frio Pulse/Heartbeat: degradação segura antes do teto.
setInterval(()=>{
  const mode=memoryMode(); health.memoryMode=mode; health.rssMB=rssMB(); health.memoryBudgetMB=MEMORY_BUDGET_MB;
  if(mode==='PRESSURE'||mode==='DEGRADED'||mode==='CRITICAL') runCacheJanitor(true);
  if(mode==='CRITICAL') console.error(`[MEMORY] teto ${MEMORY_BUDGET_MB}MB próximo; Janitor agressivo ativo, análise profunda suspensa e Reflex/Eyes preservados.`);
},5000).unref();

// AutoResponse leve: conhecimento exato/fuzzy do servidor, sem LLM local.
async function tryAutoResponse(message){
  if(!message.guild||message.author.bot||memoryMode()==='CRITICAL') return;
  if(!await licenseGate.enabled(message.guild.id))return;
  const t=fuzzyNormalize(message.content||''); if(t.length<3||t.length>500) return;
  const cd=`ar:${message.guild.id}:${message.author.id}`; if(cooldowns.get(cd))return;
  if(!db) return;
  const {data}=await db.from('autoresponses').select('id,patterns,response,enabled,settings').eq('guild_id',message.guild.id).eq('enabled',true).limit(40).catch(()=>({data:null}));
  if(!data?.length)return;
  const row=data.find(r=>{ const channels=r.settings?.channels||[]; return (channels.length?channels.includes(message.channel.id):true) && (r.patterns||[]).some(p=>t.includes(fuzzyNormalize(p))); });
  if(row){ cooldowns.set(cd,true); await message.reply(String(row.response).slice(0,1900)).catch(()=>{}); }
}
client.on(Events.MessageCreate,m=>tryAutoResponse(m).catch(()=>{}));

// Voice Eye: registra somente mudanças de estado/canal; nunca áudio.
client.on(Events.VoiceStateUpdate, async (oldState,newState)=>{
  const guild=newState.guild||oldState.guild; if(!guild||!await licenseGate.enabled(guild.id)) return;
  const cfg=await getGuildConfig(guild.id); if(!cfg.voiceLogs?.enabled) return;
  if(oldState.channelId===newState.channelId && oldState.serverMute===newState.serverMute && oldState.serverDeaf===newState.serverDeaf) return;
  await dbInsert('audit_events',{guild_id:guild.id,event_type:'VOICE_STATE_UPDATE',actor_id:newState.id||oldState.id,target_id:newState.channelId||oldState.channelId||null,risk_score:0,severity:'STABLE',confidence:1,signals:[],decision:'OBSERVE',metadata:{oldChannelId:oldState.channelId,newChannelId:newState.channelId,serverMute:newState.serverMute,serverDeaf:newState.serverDeaf}}).catch(()=>{});
});

// Runtime diagnostic for /health consumers.
health.features={eyes:true,mind:true,languageCortex:true,central:true,devCenter:true,devCall:true,shadow:true,flows:true,staffIntegrity:true,autoresponse:true,recovery:true,standalone:false,managerIntegration:true};


// =============================================================================
// 23. BOOT / SHUTDOWN
// =============================================================================

client.once(Events.ClientReady, async c => {
  console.log(`[READY] ${c.user.tag} • ${c.guilds.cache.size} guild(s) • ping ${c.ws.ping}ms`);
  await registerCommands().catch(e => console.error('[COMMANDS]', e.message));
  setInterval(async()=>{for(const g of client.guilds.cache.values()){if(getVoiceConnection(g.id)&&!await licenseGate.enabled(g.id))getVoiceConnection(g.id)?.destroy();}},45000).unref();
  setInterval(async()=>{ for(const g of client.guilds.cache.values()){ if(!await licenseGate.enabled(g.id)){try{getVoiceConnection(g.id)?.destroy();}catch{}continue;} const cfg=await getGuildConfig(g.id); if(cfg.recovery?.enabled) await createSnapshot(g,'scheduled',client.user.id); } },30*60_000).unref();
});

async function shutdown(signal) {
  console.log(`[SHUTDOWN] ${signal}`);
  try { client.destroy(); } catch {}
  setTimeout(() => process.exit(0), 500).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', e => console.error('[UNHANDLED]', e));
process.on('uncaughtException', e => console.error('[UNCAUGHT]', e));

if (ENV.TOKEN) client.login(ENV.TOKEN).catch(e => console.error('[LOGIN]', e.message));
else console.warn('[BOOT] DISCORD_TOKEN ausente; Discord não iniciado.');
