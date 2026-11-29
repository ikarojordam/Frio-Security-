/**
 * FRIO SECURITY — Frio Mind MicroCore v2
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
} = require('discord.js');
const { createClient } = require('@supabase/supabase-js');
const express = require('express');

// =============================================================================
// 01. BOOT / ENV
// =============================================================================

const ENV = Object.freeze({
  TOKEN: process.env.DISCORD_TOKEN || '',
  CLIENT_ID: process.env.DISCORD_CLIENT_ID || '',
  SUPABASE_URL: process.env.SUPABASE_URL || '',
  SUPABASE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY || '',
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

const db = ENV.SUPABASE_URL && ENV.SUPABASE_KEY
  ? createClient(ENV.SUPABASE_URL, ENV.SUPABASE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
      realtime: { params: { eventsPerSecond: 2 } },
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
  sweep() { const t = now(); for (const [k, x] of this.map) if (x.exp < t) this.map.delete(k); }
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
setInterval(() => Object.values(memory).forEach(x => x.sweep()), 60_000).unref();

// =============================================================================
// 05. HEALTH / HEARTBEAT / SELF DEFENSE
// =============================================================================

const health = {
  startedAt: now(), events: 0, dropped: 0, decisions: 0, actions: 0,
  incidents: 0, dbErrors: 0, interactionErrors: 0, queueDepth: 0,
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
  logs: { channelId: null, security: true, moderation: true, messages: true, incidents: true },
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
  await runConfiguredFlows(evt, cfg, risk, decision);
  await executeStrategy(evt, cfg, risk, decision);
  await verifyResponse(evt, risk, decision);
}

// =============================================================================
// 20. SLASH COMMANDS — poucas portas, muita profundidade
// =============================================================================

const slash = [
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
// 21. INTERACTION ROUTER CENTRAL — acknowledgement rápido
// =============================================================================

client.on(Events.InteractionCreate, async interaction => {
  if (!interaction.inGuild()) return;
  try {
    if (interaction.isChatInputCommand()) {
      await interaction.deferReply({ ephemeral: true });
      const cfg = await getGuildConfig(interaction.guildId);
      if (interaction.commandName === 'seguranca') {
        if (!hasCapability(interaction.member, cfg, 'security.configure')) return interaction.editReply('Você não possui acesso à configuração de segurança.');
        return interaction.editReply({ content: '**Frio Security • Central**\nConfigure o sistema por categorias. A Mind continua ativa por baixo.', components: securityPanel() });
      }
      if (interaction.commandName === 'info') {
        const pulse = memory.risk.get(`${interaction.guildId}:pulse`) || { score: 0, state: 'STABLE' };
        const diff=await shadowDiff(interaction.guild);
        return interaction.editReply(`**Frio Mind:** online\n**Pulse:** ${pulse.state}\n**Risco recente:** ${pulse.score}/100\n**Ping:** ${client.ws.ping}ms\n**RAM:** ${rssMB()}/${MEMORY_BUDGET_MB} MB\n**Shadow:** ${diff.available?`${diff.changes.length} divergência(s)`:'sem snapshot'}`);
      }
      if (interaction.commandName === 'ajuda') return interaction.editReply('Use `/seguranca` para a central. Você também pode mencionar o Frio e falar naturalmente: `monitora @membro`, `o servidor tá seguro?`, `segurança forte`, `quando perguntarem X responde Y` ou `se X então alerta`.');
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

    if (interaction.isButton()) {
      await interaction.deferReply({ ephemeral: true });
      const cfg = await getGuildConfig(interaction.guildId);
      const [root, action, value] = interaction.customId.split(':');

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
        if (action === 'logs') return interaction.editReply({content:'**Auditoria**\nRetenção configurada: **'+cfg.retentionDays+' dias** • Canal: '+(cfg.logs?.channelId?`<#${cfg.logs.channelId}>`:'não configurado')+'.',components:[]});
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
  const cfg = await getGuildConfig(message.guild.id);
  if (!cfg.prefixEnabled || !message.content.startsWith(ENV.PREFIX)) return;
  const [raw, ...args] = message.content.slice(ENV.PREFIX.length).trim().split(/\s+/);
  const cmd = raw?.toLowerCase();
  const aliases = { expulsar: 'kick', castigo: 'timeout', security: 'seguranca' };
  const action = aliases[cmd] || cmd;

  if (['status','seguranca'].includes(action)) {
    const p = memory.risk.get(`${message.guild.id}:pulse`) || { score: 0, state: 'STABLE' };
    return message.reply(`Frio Mind: **online** • ${p.state} • ${p.score}/100`).catch(() => {});
  }
  if (action === 'watch') {
    if (!hasCapability(message.member, cfg, 'security.configure')) return;
    const target = message.mentions.members.first();
    if (!target) return message.reply(`Uso: ${ENV.PREFIX}watch @membro`).catch(() => {});
    return message.reply(`Use \`/seguranca\` ou diga **Frio, monitora ${target}** para receber a prévia e confirmação.`).catch(() => {});
  }
  if (['ban','kick','timeout','lock','unlock','lockall','unlockall','clear'].includes(action)) {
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

const MEMORY_BUDGET_MB = Number(process.env.MEMORY_BUDGET_MB || 240);
const MEMORY_SOFT_MB = Math.max(128, MEMORY_BUDGET_MB - 35);
const MIND_SESSION_TTL = 10 * 60_000;
const mindSessions = new TTLMap(1200, MIND_SESSION_TTL);
const rateBuckets = new TTLMap(5000, 60_000);
const cooldowns = new TTLMap(5000, 60_000);

function rssMB(){ return Math.round(process.memoryUsage().rss / 1024 / 1024); }
function memoryMode(){ const r=rssMB(); return r >= MEMORY_BUDGET_MB ? 'CRITICAL' : r >= MEMORY_SOFT_MB ? 'DEGRADED' : 'NORMAL'; }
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
  'tá seguro':'security_status','pq':'why','por que':'why','porque':'why','oque aconteceu':'incident_explain'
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
    ['SHADOW_SNAPSHOT',/(snapshot|salva.*estado|backup.*agora)/],['RECOVERY_STATUS',/(recovery|recupera[cç][aã]o|shadow)/]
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
  return {intent:hit?.[0]||'UNKNOWN',confidence:Math.min(.99,confidence),target,durationMs:extractDurationMs(t),normalized:t,autoResponse,flowDraft};
}

function requiredCapability(intent){
  if(['BAN_MEMBER','KICK_MEMBER','TIMEOUT_MEMBER','LOCK_CHANNEL','UNLOCK_CHANNEL'].includes(intent)) return 'moderation.execute';
  if(['WATCH_MEMBER','UNWATCH_MEMBER'].includes(intent)) return 'security.configure';
  if(['SET_PRESET_MAX','SET_PRESET_BALANCED','CREATE_FLOW','CREATE_AUTORESPONSE','SHADOW_SNAPSHOT'].includes(intent)) return 'security.configure';
  return 'security.view';
}
function isCriticalIntent(intent){ return ['BAN_MEMBER','KICK_MEMBER','SET_PRESET_MAX','CREATE_FLOW','CREATE_AUTORESPONSE'].includes(intent); }
function actionPreview(parsed){
  const target=parsed.target?`<@${parsed.target.id}>`:'nenhum';
  return `**Frio Mind • Prévia**\nIntenção: **${parsed.intent}**\nAlvo: ${target}\nConfiança: **${Math.round(parsed.confidence*100)}%**\n${isCriticalIntent(parsed.intent)?'Esta alteração exige confirmação antes da execução.':'Vou revalidar autorização e estado antes de executar.'}`;
}

async function applyNaturalAction(message, parsed, cfg, session){
  if(parsed.intent==='SECURITY_STATUS'){
    const p=memory.risk.get(`${message.guild.id}:pulse`)||{score:0,state:'STABLE'}; const diff=await shadowDiff(message.guild);
    return message.reply(`**Frio Mind** • ${p.state} • risco ${p.score}/100 • RAM ${rssMB()}/${MEMORY_BUDGET_MB} MB • Shadow ${diff.available?`${diff.changes.length} divergência(s)`:'sem snapshot'}`);
  }
  if(parsed.intent==='EXPLAIN_RISK') return message.reply(await explainGuild(message.guild.id));
  if(parsed.intent==='RECOVERY_STATUS'){ const d=await shadowDiff(message.guild); return message.reply(d.available?`Shadow ativo. Detectei **${d.changes.length}** divergência(s) estruturais.`:'Ainda não existe snapshot Shadow para comparar.'); }
  if(parsed.confidence<.72) return message.reply('Não tenho confiança suficiente para executar isso. Diga de outra forma ou mencione o alvo explicitamente.');
  const cap=requiredCapability(parsed.intent); if(!hasCapability(message.member,cfg,cap)) return message.reply('Entendi a solicitação, mas seu cargo não possui autorização para essa capacidade.');
  if(['WATCH_MEMBER','UNWATCH_MEMBER','BAN_MEMBER','KICK_MEMBER','TIMEOUT_MEMBER'].includes(parsed.intent)&&!parsed.target) return message.reply('Entendi a ação, mas não consegui identificar com segurança o membro. Mencione o alvo.');
  if(isCriticalIntent(parsed.intent)){
    session.pending={...parsed,createdAt:Date.now(),requesterId:message.author.id}; saveMindSession(message.guild.id,message.author.id,session);
    return message.reply(`${actionPreview(parsed)}\nResponda **confirmar** para continuar ou **cancelar**.`);
  }
  return executeNaturalAction(message,parsed,cfg);
}

async function executeNaturalAction(message, parsed, cfg){
  const guild=message.guild;
  if(parsed.intent==='WATCH_MEMBER'){
    const next=structuredClone(cfg); next.watchlist ||= {}; next.watchlist[parsed.target.id]={level:'reinforced',punish:false,addedBy:message.author.id,addedAt:new Date().toISOString()};
    await dbUpsert('guild_configs',{guild_id:guild.id,config:next},'guild_id'); memory.guildConfig.set(guild.id,next);
    await dbInsert('watchlist',{guild_id:guild.id,user_id:parsed.target.id,level:'reinforced',settings:{punish:false},reason:'Frio Mind',added_by:message.author.id}).catch(()=>{});
    return message.reply(`${parsed.target} entrou em **monitoramento reforçado**. Isso não habilita punição automática.`);
  }
  if(parsed.intent==='UNWATCH_MEMBER'){
    const next=structuredClone(cfg); if(next.watchlist) delete next.watchlist[parsed.target.id]; await dbUpsert('guild_configs',{guild_id:guild.id,config:next},'guild_id'); memory.guildConfig.set(guild.id,next);
    return message.reply(`${parsed.target} foi removido do monitoramento.`);
  }
  if(parsed.intent==='TIMEOUT_MEMBER'){
    const ms=parsed.durationMs||10*60_000; if(!parsed.target.moderatable) return message.reply('Não consigo aplicar timeout nesse membro por hierarquia/permissões.');
    await parsed.target.timeout(ms,`Frio Mind • solicitado por ${message.author.id}`); return message.reply(`Timeout aplicado e auditável por **${Math.round(ms/60000)} min**.`);
  }
  if(parsed.intent==='BAN_MEMBER'){
    if(!parsed.target.bannable) return message.reply('Não consigo banir esse membro por hierarquia/permissões.');
    await parsed.target.ban({reason:`Frio Mind • confirmado por ${message.author.id}`}); return message.reply('Banimento confirmado e executado.');
  }
  if(parsed.intent==='KICK_MEMBER'){
    if(!parsed.target.kickable) return message.reply('Não consigo expulsar esse membro por hierarquia/permissões.');
    await parsed.target.kick(`Frio Mind • confirmado por ${message.author.id}`); return message.reply('Expulsão confirmada e executada.');
  }
  if(parsed.intent==='LOCK_CHANNEL'||parsed.intent==='UNLOCK_CHANNEL'){
    const deny=parsed.intent==='LOCK_CHANNEL'; await message.channel.permissionOverwrites.edit(guild.roles.everyone,{SendMessages:deny?false:null},{reason:`Frio Mind • ${message.author.id}`});
    return message.reply(deny?'Canal bloqueado.':'Bloqueio de envio removido.');
  }
  if(parsed.intent==='SET_PRESET_MAX'||parsed.intent==='SET_PRESET_BALANCED'){
    const next=structuredClone(cfg); next.mode=parsed.intent==='SET_PRESET_MAX'?'maximum':'balanced'; next.autonomy=parsed.intent==='SET_PRESET_MAX'?'protect':'alert';
    await dbUpsert('guild_configs',{guild_id:guild.id,config:next},'guild_id'); memory.guildConfig.set(guild.id,next); return message.reply(`Preset alterado para **${next.mode}**.`);
  }
  if(parsed.intent==='CREATE_AUTORESPONSE'){
    if(!parsed.autoResponse?.patterns?.length || !parsed.autoResponse?.response) return message.reply('Entendi que você quer criar uma resposta, mas use: `Frio, quando perguntarem X responde Y`.');
    await dbInsert('autoresponses',{guild_id:guild.id,name:`Mind ${Date.now()}`,patterns:parsed.autoResponse.patterns,response:parsed.autoResponse.response,settings:{cooldownSeconds:30,source:'mind'},enabled:true,created_by:message.author.id});
    return message.reply(`AutoResponse criada para **${parsed.autoResponse.patterns[0]}**.`);
  }
  if(parsed.intent==='CREATE_FLOW'){
    if(!parsed.flowDraft) return message.reply('Entendi que você quer um Flow, mas preciso do formato `Frio, se <condição> então <alerta|loga|abre incidente|snapshot>`.');
    const actionMap={'alerta':'log','avisa':'log','loga':'log','abre incidente':'incident','snapshot':'snapshot'};
    await dbInsert('security_flows',{guild_id:guild.id,name:`Flow Mind ${Date.now()}`,enabled:true,mode:'simulation',trigger:{type:'ANY'},conditions:{natural:parsed.flowDraft.conditionText},actions:[{type:actionMap[parsed.flowDraft.actionText]||'log'}],priority:100,created_by:message.author.id,updated_by:message.author.id});
    memory.flows.delete(guild.id); return message.reply('Flow criado em **modo simulação**. Ative depois de revisar o comportamento no painel/SQL.');
  }
  if(parsed.intent==='SHADOW_SNAPSHOT'){ await createSnapshot(guild,'manual',message.author.id); return message.reply('Snapshot Shadow criado.'); }
  return message.reply('A intenção foi entendida, mas esse executor ainda não possui uma ação segura vinculada.');
}

async function handleMindConversation(message){
  if(!message.guild||message.author.bot||!client.user) return;
  const mentioned=message.mentions.users.has(client.user.id); const prefix=/^frio[,\s]/i.test(message.content||'');
  const s=getMindSession(message.guild.id,message.author.id);
  const continuation=s.pending && /^(confirm|confirmar|isso|sim|cancel|cancela|não|nao)\b/i.test((message.content||'').trim());
  if(!mentioned&&!prefix&&!continuation) return;
  const cfg=await getGuildConfig(message.guild.id); if(!cfg.mind?.enabled) return;
  const clean=(message.content||'').replace(new RegExp(`<@!?${client.user.id}>`,'g'),'').replace(/^frio[,\s]*/i,'').trim();
  const parsed=inferConversationalIntent(clean,message,s); boundedPush(s.history,{role:'user',text:clean.slice(0,300),ts:Date.now()},8);
  if(parsed.intent==='CANCEL_PENDING'){ s.pending=null; saveMindSession(message.guild.id,message.author.id,s); return message.reply('Operação cancelada.'); }
  if(parsed.intent==='CONFIRM_PENDING'){
    const p=s.pending; if(!p||Date.now()-p.createdAt>120000){ s.pending=null; saveMindSession(message.guild.id,message.author.id,s); return message.reply('A confirmação expirou. Faça a solicitação novamente.'); }
    const fresh=await getGuildConfig(message.guild.id); if(!hasCapability(message.member,fresh,requiredCapability(p.intent))){ s.pending=null; saveMindSession(message.guild.id,message.author.id,s); return message.reply('Sua autorização mudou antes da execução. Operação interrompida.'); }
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
  if(mode==='DEGRADED'){
    // Não remove proteção: reduz somente contexto/caches não críticos.
    while(mindSessions.map?.size>500){ const k=mindSessions.map.keys().next().value; mindSessions.map.delete(k); }
  }
  if(mode==='CRITICAL') console.error(`[MEMORY] teto ${MEMORY_BUDGET_MB}MB atingido; análise profunda suspensa, Reflex/Eyes continuam ativos.`);
},5000).unref();

// AutoResponse leve: conhecimento exato/fuzzy do servidor, sem LLM local.
async function tryAutoResponse(message){
  if(!message.guild||message.author.bot||memoryMode()==='CRITICAL') return;
  const t=fuzzyNormalize(message.content||''); if(t.length<3||t.length>500) return;
  const cd=`ar:${message.guild.id}:${message.author.id}`; if(cooldowns.get(cd))return;
  if(!db) return;
  const {data}=await db.from('autoresponses').select('id,patterns,response,enabled,settings').eq('guild_id',message.guild.id).eq('enabled',true).limit(40).catch(()=>({data:null}));
  if(!data?.length)return;
  const row=data.find(r=>{ const channels=r.settings?.channels||[]; return (channels.length?channels.includes(message.channel.id):true) && (r.patterns||[]).some(p=>t.includes(fuzzyNormalize(p))); });
  if(row){ cooldowns.set(cd,true); await message.reply(String(row.response).slice(0,1900)).catch(()=>{}); }
}
client.on(Events.MessageCreate,m=>tryAutoResponse(m).catch(()=>{}));

// Runtime diagnostic for /health consumers.
health.features={eyes:true,mind:true,languageCortex:true,shadow:true,flows:true,staffIntegrity:true,autoresponse:true,recovery:true,standalone:true};


// =============================================================================
// 23. BOOT / SHUTDOWN
// =============================================================================

client.once(Events.ClientReady, async c => {
  console.log(`[READY] ${c.user.tag} • ${c.guilds.cache.size} guild(s) • ping ${c.ws.ping}ms`);
  await registerCommands().catch(e => console.error('[COMMANDS]', e.message));
  setInterval(async()=>{ for(const g of client.guilds.cache.values()){ const cfg=await getGuildConfig(g.id); if(cfg.recovery?.enabled) await createSnapshot(g,'scheduled',client.user.id); } },30*60_000).unref();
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
