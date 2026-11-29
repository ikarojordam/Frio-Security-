'use strict';
const {createClient}=require('@supabase/supabase-js');
const {PermissionFlagsBits}=require('discord.js');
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
 async function lookup(gid,force=false){let hit=cache.get(gid);if(!force&&hit&&Date.now()-hit.ts<ttl)return hit.row;if(inFlight.has(gid))return inFlight.get(gid);const task=(async()=>{try{const row=await result(db.from('frio_licenses').select('id,owner_id,guild_id,state,expires_at,revision,activated_at').eq('product',product).eq('guild_id',gid).neq('state','revoked').maybeSingle());if(cache.size>=2000)cache.delete(cache.keys().next().value);cache.set(gid,{row,ts:Date.now()});return row;}catch(e){cache.delete(gid);console.warn('[LICENCE]',e.message);return null;}finally{inFlight.delete(gid);}})();inFlight.set(gid,task);return task;}
 async function activate(guild,row){if(!row||row.state!=='pending'||Date.parse(row.expires_at)<=Date.now())return;let member;try{member=await guild.members.fetch(row.owner_id);}catch{return;}if(guild.ownerId!==row.owner_id&&!member.permissions.has(PermissionFlagsBits.ManageGuild))return;const changed=await result(db.from('frio_licenses').update({state:'active',activated_at:new Date().toISOString(),heartbeat_at:new Date().toISOString(),revision:row.revision+1}).eq('id',row.id).eq('revision',row.revision).eq('state','pending').select('id'));cache.delete(guild.id);if(changed.length){await audit(db,'INSTALLATION_ACTIVATED',{actor_id:row.owner_id,owner_id:row.owner_id,guild_id:guild.id,product,license_id:row.id});try{await member.send(`**Frio ${product==='security'?'Security':'Tickets'} • Premium ativado**\nServidor: ${guild.name}\nLicença: ${row.id}\nValidade: <t:${Math.floor(Date.parse(row.expires_at)/1000)}:F>`);await audit(db,'ACTIVATION_DM_SENT',{owner_id:row.owner_id,guild_id:guild.id,product,license_id:row.id});}catch{await audit(db,'ACTIVATION_DM_FAILED',{owner_id:row.owner_id,guild_id:guild.id,product,license_id:row.id});}}}
 async function registerApplication(){if(applicationRegistered||!client.user?.id)return;try{await result(db.from('frio_applications').upsert({product,client_id:client.user.id,updated_at:new Date().toISOString()},{onConflict:'product',ignoreDuplicates:true}));const r=await result(db.from('frio_applications').select('client_id').eq('product',product).single());if(r.client_id!==client.user.id)throw Error('A aplicação já está registrada com outra identidade.');applicationRegistered=true;console.info('[ECOSYSTEM] Aplicação registrada: '+product);}catch(e){console.warn('[APPLICATION_REGISTRY]',e.message);}}
 async function tick(){if(ticking)return;ticking=true;try{await registerApplication();for(const g of client.guilds.cache.values()){const row=await lookup(g.id,true);if(!row)continue;if(row.state==='pending')await activate(g,row);if(valid(row))await result(db.from('frio_licenses').update({heartbeat_at:new Date().toISOString()}).eq('id',row.id).eq('revision',row.revision).eq('state','active'));}}catch(e){console.warn('[LICENCE HEARTBEAT]',e.message);}finally{ticking=false;}}
 client.once('clientReady',()=>{void tick();setInterval(tick,45000).unref();});client.on('guildCreate',async g=>{try{await activate(g,await lookup(g.id,true));}catch(e){console.warn('[INSTALL]',e.message);}});client.on('guildDelete',g=>cache.delete(g.id));setInterval(()=>{for(const [id,v] of cache)if(Date.now()-v.ts>120000)cache.delete(id);},30000).unref();
 return {enabled:async gid=>Boolean(gid&&valid(await lookup(gid))),status:lookup};}
module.exports={integrationDb,integrationConfigured,integrationCredentials,result,audit,productGate};
