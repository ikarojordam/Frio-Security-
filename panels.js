'use strict';
const {TTL}=require('./database'),{RULES}=require('./security');
const fs=require('node:fs'),path=require('node:path');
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
const LOGS=LOG_EVENT_CATALOG.map(([id,label,group])=>({id,label,group}));
// V2: mantém 68 rotas; os novos eventos substituem rotas legadas não emitidas pela V2.
const replacements={watchlist:['appeal','Contestação','moderation'],natural_config:['license','Licença','system'],autoresponse:['render','Renderização','system'],flow_run:['diagnostic','Diagnóstico','system'],shadow_diff:['report','Relatório','system'],central_use:['backup_failure','Falha de backup','security'],clear:['message_bulk_delete','Limpeza em massa','messages'],lock:['invite_create','Convite criado','integrations'],unlock:['invite_delete','Convite excluído','integrations'],bot_permission:['member_timeout_end','Fim de castigo','moderation']};
for(let i=0;i<LOGS.length;i++){const x=replacements[LOGS[i].id];if(x)LOGS[i]={id:x[0],label:x[1],group:x[2]};}
const HUBS={home:'Central de configuração',anti:'Segurança automática',logs:'Log Studio',mind:'Frio Mind',mod:'Moderação',incident:'Incidentes',doctor:'Frio Doctor',health:'Frio Health',restore:'Shadow / Restore',license:'Licença',visual:'Frio Render',dev:'Hub DEV',server:'Informações do servidor',user:'Informações do membro',help:'Ajuda',timeline:'Timeline',report:'Relatórios'};
const images=new TTL(8,30000),avatars=new TTL(64,300000),emojis=new Map();
const crypto=require('node:crypto');let running=false;const jobs=[],pendingRenders=new Map();let sharpEngine;
const stats={ok:0,failed:0,cached:0,skipped:0,lastError:null};
const safe=s=>String(s??'—').replace(/[\r\n\t]/g,' ').replace(/[\x00-\x08\x0b-\x1f]/g,'').replace(/[\ufffe\uffff]/g,'').slice(0,200).toWellFormed();
const xml=s=>safe(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&apos;');
const colorOf=c=>/^#[0-9a-f]{6}$/i.test(c||'')?c:'#67c8ef';
function wrap(s,max){const a=Array.from(safe(s));const lines=[];while(a.length){let end=Math.min(a.length,max);if(end<a.length){const pos=a.slice(0,end).lastIndexOf(' ');if(pos>=Math.floor(max/2))end=pos;}lines.push(a.splice(0,end).join('').trim());while(a[0]===' ')a.shift();}return lines.length?lines:['—'];}
function short(s,max){const a=Array.from(safe(s));return a.length>max?a.slice(0,max-1).join('')+'…':a.join('');}
function makeSvg({title,subtitle,rows,color,icon}){const width=1200,shown=rows.slice(0,32),cols=3,parts=[];color=colorOf(color);const chunks=[];let y=186;for(let start=0;start<shown.length;start+=cols){const cards=shown.slice(start,start+cols).map(([k,v])=>({label:wrap(k,26),value:wrap(v,22)}));const h=Math.max(110,...cards.map(c=>22+c.label.length*23+c.value.length*31+22));chunks.push({cards,y,h});y+=h+14;}const height=Math.max(420,y+60);const t=(x,y,s,size,fill='#edf6ff',weight=400)=>`<text x="${x}" y="${y}" font-family="DejaVu Sans" font-size="${size}" font-weight="${weight}" fill="${fill}">${xml(s)}</text>`;
parts.push(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><defs><linearGradient id="bg" x2="100%" y2="100%"><stop stop-color="#12243a"/><stop offset="1" stop-color="#080e19"/></linearGradient></defs><rect width="1200" height="${height}" rx="24" fill="url(#bg)"/><rect x="0" y="0" width="8" height="${height}" fill="${color}"/><path d="M50 27H78V48Q78 61 64 68Q50 61 50 48Z" fill="none" stroke="${color}" stroke-width="3"/><path d="M57 46L63 52L72 39" fill="none" stroke="${color}" stroke-width="3"/>`,t(94,48,'FRIO SECURITY  /  VISUAL ENGINE V2',20,'#9ebbd4',700),t(48,112,(short(title,36).trim()||'Frio Security'),38,'#f4f9ff',700),t(48,151,short(subtitle,66),23,'#adc4da'),'<path d="M48 167H1152" stroke="#31485f"/>');
if(icon){
  parts.push(`<image x="1065" y="56" width="88" height="88" xlink:href="data:image/png;base64,${icon.toString('base64')}"/>`);
}
for(const {cards,y,h} of chunks){cards.forEach((c,i)=>{const x=48+i*374;parts.push(`<rect x="${x}" y="${y}" width="354" height="${h}" rx="14" fill="#15263a" stroke="#31465d"/><rect x="${x+15}" y="${y+16}" width="4" height="17" rx="2" fill="${color}"/>`);let ty=y+32;c.label.forEach(l=>{parts.push(t(x+28,ty,l,17,'#a9c2d9',600));ty+=23;});ty+=9;c.value.forEach(l=>{parts.push(t(x+20,ty,l,23,'#f1f7ff',700));ty+=31;});});}
if(!shown.length)parts.push(t(48,235,'Sem dados disponíveis.',24,'#adc4da'));parts.push(`<path d="M48 ${height-49}H1152" stroke="#31485f"/>`,t(48,height-22,'FRIO APPLICATIONS  •  '+new Date().toISOString().slice(0,16).replace('T',' ')+' UTC',16,'#8aa8c1'),'</svg>');return {svg:parts.join(''),width,height};}
function sharp(){if(!sharpEngine){sharpEngine=require('sharp');sharpEngine.cache(false);sharpEngine.concurrency(1);}return sharpEngine;}
const mask=Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="88" height="88"><circle cx="44" cy="44" r="44" fill="white"/></svg>');
const pngSignature=Buffer.from([137,80,78,71,13,10,26,10]);
const fontFiles=['DejaVuSans.ttf','DejaVuSans-Bold.ttf'].map(name=>path.join(__dirname,'assets','fonts',name));
const font={fontFiles,loadSystemFonts:false,defaultFontFamily:'DejaVu Sans'};

async function downloadAvatar(icon){
  const url=new URL(icon);
  if(url.protocol!=='https:'||url.hostname!=='cdn.discordapp.com'||url.username||url.password||url.port)return null;
  const res=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(1200)});
  if(!res.ok||!res.body){
    await res.body?.cancel();
    return null;
  }
  const reader=res.body.getReader(),chunks=[];
  let size=0;
  try{
    while(true){
      const {done,value}=await reader.read();
      if(done)break;
      size+=value.byteLength;
      if(size>500000){
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  }finally{
    reader.releaseLock();
  }
  return sharp()(Buffer.concat(chunks,size),{limitInputPixels:1048576})
    .resize(88,88,{fit:'cover'})
    .ensureAlpha()
    .composite([{input:mask,blend:'dest-in'}])
    .png({compressionLevel:3})
    .toBuffer();
}

async function avatar(icon){
  if(!icon)return null;
  const cached=avatars.get(icon);
  if(cached!==undefined)return cached;
  const image=await downloadAvatar(icon).catch(()=>null);
  return avatars.set(icon,image,image?300000:5000);
}

function reportError(code){stats.failed++;stats.lastError=String(code||'unknown').replace(/[^a-zA-Z0-9_.-]/g,'').slice(0,80);console.warn('[RENDER]',stats.lastError);}

function hasHeaderText(pixels,width){
  // A cor do texto do título é exclusiva desta região, antes do avatar.
  const scale=width/1200;
  for(let y=Math.floor(74*scale);y<Math.ceil(115*scale);y++){
    for(let x=Math.floor(48*scale);x<Math.floor(1040*scale);x++){
      const offset=(y*width+x)*4;
      if(pixels[offset]===244&&pixels[offset+1]===249&&pixels[offset+2]===255)return true;
    }
  }
  return false;
}

async function draw(data){
  // Evita alocar a imagem em tamanho completo quando o bot já usa muita RAM.
  const compact=process.memoryUsage().rss>=220*1024*1024;
  const icon=compact?null:await avatar(data.icon);
  const {svg}=makeSvg({...data,icon});
  const {renderAsync}=require('@resvg/resvg-js');
  const image=await renderAsync(svg,{font,fitTo:{mode:'width',value:compact?720:900}});
  const pixels=image.pixels;
  if(!hasHeaderText(pixels,image.width))throw Error('RENDER_TEXT_MISSING');
  const buffer=await sharp()(pixels,{raw:{width:image.width,height:image.height,channels:4}})
    .png({compressionLevel:3})
    .toBuffer();
  if(!buffer.subarray(0,8).equals(pngSignature)||buffer.length>4*1024*1024)throw Error('PNG_INVALID');
  return {buffer,ttl:!compact&&(!data.icon||icon)?30000:5000};
}

async function drainRender(){
  if(running)return;
  running=true;
  try{
    while(jobs.length){
      const job=jobs.shift();
      let result=null;
      try{
        const skipReason=Date.now()-job.created>8000?'QUEUE_TIMEOUT':
          process.memoryUsage().rss>=275*1024*1024?'MEMORY_LIMIT':null;
        if(skipReason){
          stats.skipped++;
          stats.lastError=skipReason;
          console.warn('[RENDER]',stats.lastError);
          continue;
        }
        const {buffer,ttl}=await draw(job.data);
        result=buffer;
        stats.ok++;
        stats.lastError=null;
        if(buffer.length<=768*1024)images.set(job.key,buffer,ttl);
      }catch(error){
        reportError(error.code||error.message||error.name);
      }finally{
        pendingRenders.delete(job.key);
        job.resolve(result);
      }
    }
  }finally{
    running=false;
  }
}
async function render({title,subtitle,rows,color='#67c8ef',scope='',icon=null}){const data={title:safe(title),subtitle:safe(subtitle),rows:(Array.isArray(rows)?rows:[]).slice(0,32).map(([k,v])=>[safe(k),safe(v)]),color:colorOf(color),icon};const key=crypto.createHash('sha256').update(JSON.stringify([scope,data])).digest('hex');const cached=images.get(key);if(cached){stats.cached++;return cached;}if(pendingRenders.has(key))return pendingRenders.get(key);if(jobs.length>=6){stats.skipped++;stats.lastError='QUEUE_FULL';console.warn('[RENDER] QUEUE_FULL');return null;}let resolve;const promise=new Promise(r=>resolve=r);pendingRenders.set(key,promise);jobs.push({key,data,resolve,created:Date.now()});void drainRender();return promise;}
function renderStatus(){return {...stats,queued:jobs.length,engine:'resvg / Sharp local'};}
async function renderProbe(){const b=await render({title:'Frio Render',subtitle:'Autodiagnóstico',rows:[['PNG','Teste de inicialização']],scope:'__probe'});console.info('[RENDER_BOOT]',b?'PNG_OK resvg texto confirmado '+b.length+' bytes':'PNG_FALLBACK '+(stats.lastError||'unknown'));return Boolean(b);}
const text=content=>({type:10,content:String(content).slice(0,3900)});
const row=(...components)=>({type:1,components});
function btn(id,label,style=2){const e=emojis.get(id.split(':').at(-1))||emojis.get('hub');return {type:2,custom_id:'fs:'+id,label:label.slice(0,80),style,...(e?{emoji:{id:e.id,name:e.name,animated:e.animated}}:{})};}
function select(id,options,placeholder){return row({type:3,custom_id:'fs:'+id,placeholder,options:options.slice(0,25).map(o=>{const e=emojis.get(o.value)||emojis.get('hub');return {label:o.label.slice(0,100),value:o.value,...(o.description?{description:o.description.slice(0,100)}:{}),...(e?{emoji:{id:e.id,name:e.name,animated:e.animated}}:{})};})});}
function channelSelect(id){return row({type:8,custom_id:'fs:'+id,placeholder:'Selecione o canal de texto',channel_types:[0,5]});}
function userSelect(id){return row({type:5,custom_id:'fs:'+id,placeholder:'Escolha um membro'});}
async function payload(title,subtitle,rows,controls=[],opts={}){const img=opts.noImage?null:await render({title,subtitle,rows,color:opts.color,scope:opts.scope,icon:opts.icon});const name=img?'frio-'+crypto.randomBytes(5).toString('hex')+'.png':null;const summary=rows.map(([k,v])=>`**${safe(k)}:** ${safe(v)}`).join('\n').slice(0,3600)||'Sem dados.';const content=[text('## '+title+'\n'+subtitle),...(img?[{type:12,items:[{media:{url:'attachment://'+name},description:safe('Resumo visual de '+title)}]}]:opts.noImage?[]:[text('-# Imagem indisponível neste momento. Consulte o resumo abaixo.')]),text(summary),...controls,text('-# Frio Applications • Security V2')];return {flags:32768,components:[{type:17,accent_color:parseInt(colorOf(opts.color).slice(1),16),components:content}],files:img?[{attachment:img,name}]:[],allowedMentions:{parse:[]}};}
function withoutImage(p){if(!p||typeof p==='string'||!p.files?.length)return p;return {...p,files:[],components:p.components.map(c=>c.type===17?{...c,components:c.components.flatMap(x=>x.type===12?[text('-# Não foi possível anexar a imagem. Confira as permissões e os logs do Discord.')]:[x])}:c)};}
async function loadEmojis(client){const manager=client.application.emojis;const all=await manager.fetch();for(const e of all.values())if(e.name.startsWith('fs_'))emojis.set(e.name.slice(3),e);const root=path.join(__dirname,'assets','emojis');for(const dir of ['static','animated']){const folder=path.join(root,dir);if(!fs.existsSync(folder))continue;for(const file of (await fs.promises.readdir(folder)).filter(x=>/\.(png|gif)$/.test(x))){const name=path.basename(file,path.extname(file));if(emojis.has(name))continue;try{const e=await manager.create({name:'fs_'+name,attachment:await fs.promises.readFile(path.join(folder,file))});emojis.set(name,e);}catch(e){console.warn('[EMOJI]',name,e.code||e.name);if(e.status===429)return;}}}}
function mainNav(){return select('hub',Object.entries(HUBS).filter(([k])=>!['server','user','dev','help'].includes(k)).map(([value,label])=>({label,value})),'Escolha um sistema');}
function menuRules(cfg){return select('rule',Object.entries(RULES).map(([value,label])=>({label,value,description:cfg.anti?.[value]?.enabled?'Ativado':'Desativado'})),'Configure uma proteção');}
function logGroup(){return select('loggroup',[...new Set(LOGS.map(l=>l.group))].map(value=>({label:value,value})),'Categoria de logs');}
function logList(group,cfg){return select('logevent',LOGS.filter(l=>l.group===group).map(l=>({label:l.label,value:l.id,description:cfg.logs?.events?.[l.id]?.enabled?'Ativado':'Desativado'})),'Escolha um evento');}
module.exports={LOGS,HUBS,payload,render,renderProbe,renderStatus,withoutImage,makeSvg,btn,row,select,text,mainNav,menuRules,logGroup,logList,channelSelect,userSelect,loadEmojis,sweep:()=>{images.sweep();avatars.sweep();}};
if(process.env.NODE_TEST_CONTEXT && require.main===module){const test=require('node:test'),assert=require('node:assert/strict');test('68 logs únicos',()=>{assert.equal(LOGS.length,68);assert.equal(new Set(LOGS.map(x=>x.id)).size,68);});test('payload de fallback V2 sem content ou embed',async()=>{const p=await payload('Teste','Sub',[['Teste','123']],[],{noImage:true});assert.equal(p.flags,32768);assert.equal(p.components[0].type,17);assert.equal(p.files.length,0);assert.equal(p.content,undefined);});}

if(process.env.NODE_TEST_CONTEXT && require.main===module){const test=require('node:test'),assert=require('node:assert/strict');let available=true;try{require.resolve('sharp');}catch{available=false;}test('render PNG real', {skip:!available},async()=>{const b=await render({title:'Frio',subtitle:'Diagnóstico',rows:[['RAM','120 MB']]});assert.ok(b&&b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])));});}

if(process.env.NODE_TEST_CONTEXT && require.main===module){const test=require('node:test'),assert=require('node:assert/strict');test('SVG inclui 24 cartões e escapa XML',()=>{const x=makeSvg({title:'A < B & C',subtitle:'Teste',rows:Array.from({length:24},(_,i)=>['Regra '+i,'1234567890123456789']),color:'bad'});assert.ok(x.svg.includes('A &lt; B &amp; C'));assert.ok(x.svg.includes('Regra 23'));assert.ok(x.height>900);assert.ok(x.svg.includes('1234567890123456789'));});test('PNG concorrente, cache e referência do anexo',{skip:(()=>{try{require.resolve('sharp');return false;}catch{return true;}})()},async()=>{const rows=[['ID','1573403271047938088'],['Nome','Frio & Segurança']];const opts={scope:'test'};const [a,b]=await Promise.all([payload('Servidor','Teste',rows,[],opts),payload('Servidor','Teste',rows,[],opts)]);for(const p of [a,b]){assert.ok(p.files[0].attachment.length>1000);const media=p.components[0].components.find(x=>x.type===12);assert.equal(media.items[0].media.url,'attachment://'+p.files[0].name);assert.equal(withoutImage(p).files.length,0);assert.ok(!withoutImage(p).components[0].components.some(x=>x.type===12));}assert.notEqual(a.files[0].name,b.files[0].name);assert.deepEqual(a.files[0].attachment,b.files[0].attachment);assert.ok(renderStatus().ok>0);});}
