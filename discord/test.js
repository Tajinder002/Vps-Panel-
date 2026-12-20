"use strict";
const assert=require("node:assert/strict");
const Database=require("better-sqlite3");
const {EventEmitter}=require("node:events");
const {commands,controls}=require("./commands");
const {validate}=require("./index");
const {ApplicationCommandManager}=require("discord.js");
const progress=new EventEmitter();
const db=new Database(":memory:");
const get=(q,...p)=>db.prepare(q).get(...p),all=(q,...p)=>db.prepare(q).all(...p),run=(q,...p)=>db.prepare(q).run(...p);
const guild="100000000000000001",alice="100000000000000002",admin="100000000000000003",bob="100000000000000004";
const cfg=validate({enabled:true,guild,url:"https://panel.example.org",dms:true});
assert.throws(()=>validate({...cfg,url:"http://panel.example.org"}));
assert.throws(()=>validate({...cfg,staff:["delete"]}));
assert.throws(()=>validate({...cfg,customerRole:guild}));
const defs=commands(cfg);
assert.equal(defs.find(x=>x.name==="admin").default_member_permissions,"0");
for(const x of defs){
  const cmd=ApplicationCommandManager.transformCommand(x);
  assert(cmd.name);
  for(const option of cmd.options||[]){
    let optional=false;
    for(const arg of option.options||[]){
      if(!arg.required)optional=true;
      if(optional)assert(!arg.required);
    }
  }
}
db.exec(`
CREATE TABLE users (id INTEGER PRIMARY KEY,username,role,active,discord_id);
CREATE TABLE nodes(id INTEGER PRIMARY KEY,name,enabled,location,kind,maintenance);
CREATE TABLE servers(id INTEGER PRIMARY KEY,name,node_id,user_id,is_suspended,expires_at,os_type,os_label,lxd,type,vmid);
CREATE TABLE discord_renewals(id INTEGER PRIMARY KEY,server,owner,state);
CREATE TABLE discord_state(name TEXT PRIMARY KEY,value);
CREATE TABLE vm_templates(id INTEGER PRIMARY KEY,name,lxd,node_id,cores,memory,disk_size);
INSERT INTO nodes VALUES(1,'India',1,'IN','normal',0);
INSERT INTO users VALUES(1,'alice','user',1,'${alice}'),(2,'admin','admin',1,'${admin}'),(3,'bob','user',1,'${bob}');
INSERT INTO servers VALUES(5,'Game',1,1,0,null,'linux','Ubuntu','{}','lxc',111);
INSERT INTO vm_templates VALUES(7,'Tiny','{"image":"images:debian/12"}',1,1,1024,5);
`);
const calls=[],messages=[];
const ctx={get,all,run,settings:()=>cfg,progress,log(){},channel:async()=>{},action:async(...args)=>calls.push(args),
  metrics:async()=>({status:"running",cpu:0.15}),nodes:async()=>[],client:()=>({isReady:()=>true,guilds:{cache:new Map([[guild,{}]])}}),
  send:async()=>{},dm:async(...args)=>messages.push(args),problem:x=>assert.fail(x)};
const fakeClient=ctx.client();ctx.client=()=>fakeClient;
const drafts=require("./review")({...ctx,linked:id=>bot.linked(id)});
const bot=controls({...ctx,review:drafts.create});
let clock=Date.now();
const real=Date.now;
Date.now=()=>clock;
async function fire(did,cmd,args={},roles=[]){
  clock+=2000;
  let out;
  const [name,sub]=cmd.split(".");
  const click=cmd.startsWith("vps:");
  const i={memberPermissions:{has:()=>true},guildId:guild,user:{id:did},member:{roles},isChatInputCommand:()=>!click,isButton:()=>click,isStringSelectMenu:()=>false,
    customId:cmd,commandName:name,options:{getSubcommand:()=>sub,data:[{options:Object.entries(args).map(([name,value])=>({name,value}))}]},
    async deferReply({flags}){assert.equal(flags,64);this.deferred=true;},async editReply(r){out=r;}};
  await bot.handle(i);
  assert(out);
  return out;
}
const text=x=>x.embeds[0].description;
const button=(x,j=0)=>x.components[0].components[j].custom_id;
(async()=>{
  assert.match(text(await fire(alice,"vps.dashboard")),/running/);
  assert.match(text(await fire(bob,"vps.status",{server:5})),/No VPS/);
  assert.match(text(await fire(alice,"admin.list")),/denied/);
  let prompt=await fire(alice,"vps.stop",{server:5});
  await fire(bob,button(prompt));assert.equal(calls.length,0);
  await fire(alice,button(prompt,1));await fire(alice,button(prompt));assert.equal(calls.length,0);
  prompt=await fire(alice,"vps.start",{server:5});
  run("UPDATE servers SET user_id=3");
  await fire(alice,button(prompt));assert.equal(calls.length,0);
  run("UPDATE servers SET user_id=1");
  prompt=await fire(alice,"vps.restart",{server:5});
  await fire(alice,button(prompt));await fire(alice,button(prompt));
  assert.equal(calls.length,1);assert.equal(calls[0][3].action,"reboot");
  prompt=await fire(alice,"vps.stop",{server:5});
  clock+=301000;await fire(alice,button(prompt));assert.equal(calls.length,1);
  cfg.disabled=["vps.stop"];assert.match(text(await fire(alice,"vps.stop",{server:5})),/disabled/);cfg.disabled=[];
  await fire(alice,"vps.renew",{server:5});await fire(alice,"vps.renew",{server:5});
  assert.equal(all("SELECT * FROM discord_renewals").length,1);
  cfg.staffRole=bob;cfg.staff=["list"];
  assert.match(text(await fire(bob,"admin.list",{},[bob])),/Game/);
  assert.match(text(await fire(bob,"admin.delete",{server:5},[bob])),/denied/);
  const draft=await fire(admin,"admin.create",{template:7,name:"test-1",customer:alice});
  const key=new URL(draft.components[0].components[0].url).searchParams.get("review");
  assert.throws(()=>drafts.resolve(key,bot.linked(alice),true));
  const plan=drafts.resolve(key,bot.linked(admin),true);
  assert.equal(plan.body.userId,1);assert.equal(plan.route,"/admin/servers/normal");
  assert.throws(()=>drafts.resolve(key,bot.linked(admin),true));
  const updates=[];
  const custom=drafts.create(bot.linked(admin),"create",{name:"demo",customer:alice,image:"images:debian/12"},null,bot.linked(alice),async msg=>updates.push(msg));
  const data=drafts.resolve(custom.token,bot.linked(admin),true);
  assert.equal(data.body.nodeId,0);assert.equal(data.body.memory,1024);
  progress.emit("begin",custom.token,2,"job");
  progress.emit("stage","job","Creating container");
  progress.emit("end","job",9);
  await new Promise(r=>setImmediate(r));
  assert.equal(updates.length,3);
  const changes=[],role="100000000000000009";
  cfg.customerRole=role;
  const server=fakeClient.guilds.cache.get(guild);
  server.roles={cache:new Map([[role,{id:role,editable:true,permissions:{bitfield:0n}}]])};
  const assigned=new Map();
  server.members={fetch:async ({user})=>{
    if(!assigned.has(user))assigned.set(user,new Set());
    const cache=assigned.get(user);
    return {roles:{cache,add:async id=>{changes.push(["add",user]);cache.add(id);},
      remove:async id=>{changes.push(["remove",user]);cache.delete(id);}}};
  }};
  const scan=require("./monitor")(ctx);
  await scan();assert.equal(messages.length,0);
  run("UPDATE servers SET expires_at=?",new Date(clock+7200000).toISOString());
  await scan();await scan();
  assert.equal(messages.filter(x=>x[1].includes("expires <")).length,1);
  run("UPDATE servers SET is_suspended=1");await scan();
  assert.match(messages.at(-1)[1],/suspended/);
  assert.deepEqual(changes,[["add",alice],["remove",alice]]);
  run("UPDATE users SET discord_id=? WHERE id=3",alice);
  assert.throws(()=>bot.linked(alice));run("UPDATE users SET discord_id=? WHERE id=3",bob);
  run("UPDATE users SET active=0 WHERE id=1");
  assert.match(text(await fire(alice,"vps.dashboard")),/active account/);
  console.log("PASS Discord commands, ownership, permissions, confirmations, web review, renewal requests and notifications");
})().finally(()=>{Date.now=real;db.close()}).catch(e=>{console.error(e);process.exitCode=1});
