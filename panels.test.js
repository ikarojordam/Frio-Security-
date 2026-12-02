'use strict';

const assert=require('node:assert/strict');
const {test}=require('node:test');
const {Client,MessagePayload}=require('discord.js');
const sharp=require('sharp');
const ui=require('./panels');

test('PNG mantém texto legível e referência ao anexo na serialização do Discord',async t=>{
  const client=new Client({intents:[]});
  t.after(()=>client.destroy());
  const rows=[['Nome','Frio & Segurança'],['ID','1573403271047938088']];
  const payload=await ui.payload('Ação < revisão & segurança','Diagnóstico\uffff',rows);
  assert.equal(payload.files.length,1);

  const body=MessagePayload.create({client},{...payload,attachments:[]}).resolveBody();
  await body.resolveFiles();
  const gallery=body.body.components[0].components.find(component=>component.type===12);
  assert.equal(body.body.flags,32768);
  assert.equal(body.body.attachments[0].id,'0');
  assert.equal(gallery.items[0].media.url,'attachment://'+body.files[0].name);

  const {data,info}=await sharp(body.files[0].data)
    .extract({left:36,top:56,width:500,height:30})
    .removeAlpha()
    .raw()
    .toBuffer({resolveWithObject:true});
  let lightPixels=0;
  for(let i=0;i<data.length;i+=info.channels){
    if(data[i]>215&&data[i+1]>215&&data[i+2]>215)lightPixels++;
  }
  assert.ok(lightPixels>300);

  const fallback=MessagePayload.create({client},{...ui.withoutImage(payload),attachments:[]}).resolveBody();
  await fallback.resolveFiles();
  assert.deepEqual(fallback.body.attachments,[]);
  assert.deepEqual(fallback.files,[]);
  assert.ok(!fallback.body.components[0].components.some(component=>component.type===12));
});

test('reutiliza o avatar entre cartões diferentes',async t=>{
  const icon=await sharp({create:{width:128,height:128,channels:3,background:'red'}}).png().toBuffer();
  const fetch=t.mock.method(globalThis,'fetch',async()=>new Response(icon));
  const options={subtitle:'Servidor',rows:[['ID','123']],icon:'https://cdn.discordapp.com/icons/1/test.png'};
  const first=await ui.render({...options,title:'Primeiro painel'});
  const next=await ui.render({...options,title:'Segundo painel'});
  assert.ok(first&&next);
  assert.equal(fetch.mock.callCount(),1);
  const pixel=await sharp(next).extract({left:830,top:75,width:1,height:1}).removeAlpha().raw().toBuffer();
  assert.deepEqual([...pixel],[255,0,0]);
});

test('gera PNG compacto com RSS acima do limite anterior',async t=>{
  t.mock.method(process,'memoryUsage',()=>({rss:251*1024*1024}));
  const image=await ui.render({title:'Memória',subtitle:'Diagnóstico',rows:[['RAM','251 MB']]});
  assert.ok(image);
  assert.equal((await sharp(image).metadata()).width,720);
});

test('render compartilhado cobre hubs, subpainéis e confirmações',async()=>{
  const regular=[['Estado','Disponível'],['Configuração','Proteção automática']];
  const rules=Array.from({length:24},(_,i)=>['Regra '+(i+1),'Desativada']);
  const logControls=[ui.logGroup(),ui.row(ui.btn('back','Voltar'))];
  const cases=[
    ['Central de configuração',regular,[ui.mainNav()]],
    ['Segurança automática',rules,[ui.menuRules({})]],
    ['Log Studio',regular,logControls],
    ['Frio Mind',regular],
    ['Informações do membro',regular],
    ['Frio Health',regular],
    ['Frio Render',regular],
    ['Incidentes',[]],
    ['Relatórios',regular],
    ['Backup automático',regular],
    ['Desenvolvedores',regular],
    ['Revisar contestação',regular,[ui.row(ui.btn('back','Voltar'))]],
  ];

  for(const [title,rows,controls] of cases){
    const panel=await ui.payload(title,'Configuração do servidor',rows,controls);
    assert.equal(panel.files.length,1,title);
    const components=panel.components[0].components;
    const gallery=components.find(component=>component.type===12);
    assert.equal(gallery.items[0].media.url,'attachment://'+panel.files[0].name,title);
    for(const control of controls??[])assert.ok(components.includes(control),title);
  }

  const confirmation=ui.row(ui.btn('confirm:test','Confirmar'));
  const count=ui.renderStatus().ok;
  const panel=await ui.payload('Confirmação','Salvar alteração',regular,[confirmation],{noImage:true});
  assert.equal(panel.files.length,0);
  assert.ok(panel.components[0].components.includes(confirmation));
  assert.equal(ui.renderStatus().ok,count);
});
