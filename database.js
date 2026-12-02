'use strict';
const createClient=(...a)=>require('@supabase/supabase-js').createClient(...a);
const PermissionFlagsBits={ManageGuild:32n};
// O banco comercial pode ser o mesmo banco original. Um banco separado é opcional.
function integrationCredentials(env=process.env){
 const text=v=>String(v||'').trim();
 const sharedUrl=text(env.FRIO_SHARED_URL), sharedKey=text(env.FRIO_SHARED_SERVICE_KEY);
 if(sharedUrl||sharedKey){
  if(!sharedUrl||!sharedKey)throw Error('Banco comercial separado: preencha as duas variáveis FRIO_SHARED_* ou deixe ambas vazias para usar o Supabase original.');
  return {url:sharedUrl,key:sharedKey};
 }
 const url=text(env.SUPABASE_URL),key=text(env.SUPABASE_SERVICE_ROLE_KEY)||text(env.SUPABASE_KEY);
 if(!url||!key)throw Error('Configure SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY (ou SUPABASE_KEY com acesso service_role).');
 return {url,key};
}
function integrationConfigured(){try{integrationCredentials();return true;}catch{return false;}}
function integrationDb(){const {url,key}=integrationCredentials();return createClient(url,key,{auth:{persistSession:false,autoRefreshToken:false},realtime:{transport:require('ws')},global:{fetch:(u,o={})=>fetch(u,{...o,signal:AbortSignal.timeout(12000)})}});}
async function result(q){const {data,error}=await q;if(error)throw Error(error.code||'database_error');return data;}
async function audit(db,action,row={}){await result(db.from('frio_audit').insert({action,...row}));}
function productGate(client,product){const db=integrationDb(),cache=new Map(),inFlight=new Map();let ticking=false,applicationRegistered=false;const ttl=15000;const valid=r=>r?.state==='active'&&Date.parse(r.expires_at)>Date.now();
 async function lookup(gid,force=false){let hit=cache.get(gid);if(!force&&hit&&Date.now()-hit.ts<ttl)return hit.row;if(inFlight.has(gid))return inFlight.get(gid);const task=(async()=>{try{const row=await result(db.from('frio_licenses').select('id,owner_id,guild_id,state,plan,expires_at,revision,activated_at').eq('product',product).eq('guild_id',gid).neq('state','revoked').maybeSingle());if(cache.size>=2000)cache.delete(cache.keys().next().value);cache.set(gid,{row,ts:Date.now()});return row;}catch(e){cache.delete(gid);console.warn('[LICENCE]',e.message);return null;}finally{inFlight.delete(gid);}})();inFlight.set(gid,task);return task;}
 async function activate(guild,row){if(!row||row.state!=='pending'||Date.parse(row.expires_at)<=Date.now())return;let member;try{member=await guild.members.fetch(row.owner_id);}catch{return;}if(guild.ownerId!==row.owner_id&&!member.permissions.has(PermissionFlagsBits.ManageGuild))return;const changed=await result(db.from('frio_licenses').update({state:'active',activated_at:new Date().toISOString(),heartbeat_at:new Date().toISOString(),revision:row.revision+1}).eq('id',row.id).eq('revision',row.revision).eq('state','pending').select('id'));cache.delete(guild.id);if(changed.length){await audit(db,'INSTALLATION_ACTIVATED',{actor_id:row.owner_id,owner_id:row.owner_id,guild_id:guild.id,product,license_id:row.id});try{await member.send(`**Frio ${product==='security'?'Security':'Tickets'} • Premium ativado**\nServidor: ${guild.name}\nLicença: ${row.id}\nValidade: <t:${Math.floor(Date.parse(row.expires_at)/1000)}:F>`);await audit(db,'ACTIVATION_DM_SENT',{owner_id:row.owner_id,guild_id:guild.id,product,license_id:row.id});}catch{await audit(db,'ACTIVATION_DM_FAILED',{owner_id:row.owner_id,guild_id:guild.id,product,license_id:row.id});}}}
 async function registerApplication(){if(applicationRegistered||!client.user?.id)return;try{await result(db.from('frio_applications').upsert({product,client_id:client.user.id,updated_at:new Date().toISOString()},{onConflict:'product',ignoreDuplicates:true}));const r=await result(db.from('frio_applications').select('client_id').eq('product',product).single());if(r.client_id!==client.user.id)throw Error('A aplicação já está registrada com outra identidade.');applicationRegistered=true;console.info('[ECOSYSTEM] Aplicação registrada: '+product);}catch(e){console.warn('[APPLICATION_REGISTRY]',e.message);}}
 async function tick(){if(ticking)return;ticking=true;try{await registerApplication();for(const g of client.guilds.cache.values()){const row=await lookup(g.id,true);if(!row)continue;if(row.state==='pending')await activate(g,row);if(valid(row))await result(db.from('frio_licenses').update({heartbeat_at:new Date().toISOString()}).eq('id',row.id).eq('revision',row.revision).eq('state','active'));}}catch(e){console.warn('[LICENCE HEARTBEAT]',e.message);}finally{ticking=false;}}
 client.once('clientReady',()=>{void tick();setInterval(tick,45000).unref();});client.on('guildCreate',async g=>{try{await activate(g,await lookup(g.id,true));}catch(e){console.warn('[INSTALL]',e.message);}});client.on('guildDelete',g=>cache.delete(g.id));setInterval(()=>{for(const [id,v] of cache)if(Date.now()-v.ts>120000)cache.delete(id);},30000).unref();
 return {enabled:async gid=>Boolean(gid&&valid(await lookup(gid))),status:lookup};}
module.exports={integrationDb,integrationConfigured,integrationCredentials,result,audit,productGate};

// Storage V2: configuração por guild, escrita otimista e cache limitado.
const ROOTS = new Set(['1535751259347222538','1564632681143214091','1547438977072627792','1542496222676262942','1545438919837880421','1192230982250672158']);
class TTL {
 constructor(max=500,ms=30000){this.max=max;this.ms=ms;this.map=new Map();}
 get(k){const e=this.map.get(k);if(!e)return;if(e.exp<=Date.now()){this.map.delete(k);return;}return e.value;}
 set(k,value,ms=this.ms){this.map.delete(k);if(this.map.size>=this.max)this.map.delete(this.map.keys().next().value);this.map.set(k,{value,exp:Date.now()+ms});return value;}
 delete(k){this.map.delete(k);}
 sweep(){for(const [k,e] of this.map)if(e.exp<=Date.now())this.map.delete(k);}
 get size(){return this.map.size;}
}
const DEFAULT={enabled:true,mode:'observe',anti:{},logs:{events:{},channelId:null},immunities:{users:[],roles:[],channels:[]},securityRoles:[],moderatorRoles:[],auditorRoles:[],blockedTerms:[],blockedLinks:[],protectedRoles:[],protectedChannels:[],mind:{enabled:true},recovery:{enabled:false,snapshotMinutes:60},visual:{color:'#67c8ef'},retentionDays:30};
function merge(a,b){const out=structuredClone(a);for(const [k,v] of Object.entries(b||{})){if(['__proto__','prototype','constructor'].includes(k))continue;out[k]=v&&typeof v==='object'&&!Array.isArray(v)&&out[k]&&typeof out[k]==='object'&&!Array.isArray(out[k])?merge(out[k],v):structuredClone(v);}return out;}
function storage(){
 const url=process.env.SUPABASE_URL,key=process.env.SUPABASE_SERVICE_ROLE_KEY||process.env.SUPABASE_KEY;
 if(!url||!key)throw Error('Configure o Supabase do Security.');
 const db=createClient(url,key,{auth:{persistSession:false,autoRefreshToken:false},realtime:{transport:require('ws')},global:{fetch:(u,o={})=>fetch(u,{...o,signal:AbortSignal.timeout(10000)})}});
 const configs=new TTL(500,30000),devs=new TTL(1,30000);let writing=new Map();
 async function config(g,force=false){const cached=force?undefined:configs.get(g);if(cached)return structuredClone(cached);const row=await result(db.from('guild_configs').select('config,config_version').eq('guild_id',g).maybeSingle());const c={...merge(DEFAULT,row?.config),_version:row?.config_version??0};if(!['observe','intelligent','strict','emergency','custom'].includes(c.mode))c.mode='observe';configs.set(g,c);return structuredClone(c);}
 async function mutate(g,fn){const prev=writing.get(g)||Promise.resolve();const job=prev.catch(()=>{}).then(async()=>{const c=await config(g,true),v=c._version;delete c._version;await fn(c);const row={guild_id:g,config:c,config_version:v+1,updated_at:new Date().toISOString()};if(!v)await result(db.from('guild_configs').insert(row));else{const saved=await result(db.from('guild_configs').update(row).eq('guild_id',g).eq('config_version',v).select('guild_id'));if(!saved.length)throw Error('Configuração mudou; abra novamente.');}configs.delete(g);return config(g,true);});writing.set(g,job);try{return await job;}finally{if(writing.get(g)===job)writing.delete(g);}}
 async function insert(table,row){return result(db.from(table).insert(row).select().single());}
 async function rows(table,g,limit=20,fn=q=>q,columns='*'){return result(fn(db.from(table).select(columns).eq('guild_id',g)).order('created_at',{ascending:false}).limit(Math.min(500,limit)));}
 async function developers(){let d=devs.get('all');if(!d){d=await result(db.from('security_v2_devs').select('user_id,label').limit(200));devs.set('all',d);}return d;}
 async function isDev(id){return ROOTS.has(id)||(await developers()).some(d=>d.user_id===id);}
 async function changeDev(actor,id,label,remove=false){if(!await isDev(actor)||ROOTS.has(id)||!/^\d{17,22}$/.test(id))throw Error('Operação DEV não autorizada.');if(remove)await result(db.from('security_v2_devs').delete().eq('user_id',id));else await result(db.from('security_v2_devs').upsert({user_id:id,label:String(label).slice(0,80),added_by:actor,updated_at:new Date().toISOString()}));devs.delete('all');}
 return {db,config,mutate,insert,rows,developers,isDev,changeDev,configs,sweep(){configs.sweep();devs.sweep();}};
}
Object.assign(module.exports,{TTL,ROOTS,DEFAULT,merge,storage});
if(process.env.NODE_TEST_CONTEXT && require.main===module){const test=require('node:test'),assert=require('node:assert/strict');test('cache bounded e expiração',()=>{const c=new TTL(2,100);c.set('a',1);c.set('b',2);c.set('c',3);assert.equal(c.get('a'),undefined);assert.equal(c.size,2);});test('config preserva defaults e bloqueia prototype pollution',()=>{const c=merge(DEFAULT,JSON.parse('{"anti":{"spam":{"enabled":true}},"__proto__":{"polluted":true}}'));assert.equal(c.anti.spam.enabled,true);assert.equal(c.mode,'observe');assert.equal({}.polluted,undefined);});test('par comercial incompleto falha',()=>assert.throws(()=>integrationCredentials({FRIO_SHARED_URL:'x',SUPABASE_KEY:'y'})));}
