"use strict";
const assert=require("node:assert/strict"),Database=require("better-sqlite3");
const db=new Database(":memory:");
const get=(q,...a)=>db.prepare(q).get(...a),all=(q,...a)=>db.prepare(q).all(...a),run=(q,...a)=>db.prepare(q).run(...a);
const {commands,controls}=require("./commands"),{services}=require("./services");
const guild="100000000000000001",did="100000000000000002",admin="100000000000000003";
const cfg=require("./index").validate({enabled:true,guild,url:"https://example.org"});
const defs=commands(cfg);
assert.equal(new Set(defs.map(x=>x.name)).size,defs.length);
assert(defs.every(x=>x.default_member_permissions==="0"));
db.exec(`CREATE TABLE users(id INTEGER PRIMARY KEY,username,role,active,discord_id);
CREATE TABLE nodes(id INTEGER PRIMARY KEY,name,location,enabled,maintenance,kind,caps);
CREATE TABLE servers(id INTEGER PRIMARY KEY,name,node_id,user_id,lxd,is_suspended,expires_at);
CREATE TABLE audit_logs(id INTEGER PRIMARY KEY,action,user_id);
INSERT INTO nodes VALUES(1,'India','IN',1,0,'normal','{}');
INSERT INTO users VALUES(1,'customer','user',1,'${did}'),(2,'owner','admin',1,'${admin}');
INSERT INTO servers VALUES(1,'test',1,1,'{"cores":1,"memory":1024,"disk":5}',0,null);`);
const sent=[],calls=[],dms=[],member={permissions:{has:()=>true}};
const server={members:{fetch:async()=>member}};
const ctx={get,all,run,db,settings:()=>cfg,log(){},problem:assert.fail,
 client:()=>({isReady:()=>true,guilds:{cache:new Map([[guild,server]])}}),
 active:()=>({host:{cpus:4,maxmem:8*2**30,freeRam:7*2**30,maxdisk:200*2**30,freeDisk:149*2**30}}),
 metrics:async()=>({status:"running",cpu:.98,disk:95,maxdisk:100,netin:1,netout:5}),
 send:async(...x)=>sent.push(x),dm:async(...x)=>dms.push(x),action:async(...x)=>calls.push(x)};
const svc=ctx.services=services(ctx),bot=controls(ctx),u=bot.linked(admin);
const invoke=(op,args={})=>svc.execute(op,args,u,bot.linked);
async function fire(command,actor,permitted,dm=false){
 let reply;bot.reset();
 await bot.handle({guildId:dm?null:guild,memberPermissions:{has:()=>permitted},user:{id:actor},isChatInputCommand:()=>!dm,isButton:()=>dm,isStringSelectMenu:()=>false,
 commandName:command,customId:command,options:{getSubcommand:()=>null,data:[]},async deferReply(){this.deferred=true;},async editReply(r){reply=r;}});
 return reply.embeds[0].description;
}
(async()=>{
 assert.match(await fire("plans",admin,false),/Administrator/);
 assert.match(await fire("plans",did,true),/denied/);
 assert.match(await fire("vps:home",did,false,true),/Select a server/);
 await invoke("create-plan",{cores:2,memory:2048,disk:20,name:"Starter",days:30,inr:299});
 assert.match(await fire("vps:plans",did,false,true),/299/);
 assert.match(await invoke("stock"),/3 cores/);
 assert.match(await invoke("order",{customer:did,plan:1}),/submitted/);
 await assert.rejects(invoke("order",{customer:did,plan:1}));
 await assert.rejects(invoke("invoice",{order:1}));
 await invoke("approve",{order:1});await assert.rejects(invoke("decline",{order:1}));
 assert.match(await invoke("invoice",{order:1}),/₹299/);
 await invoke("share-user",{server:1,customer:admin});
 assert.match(svc.shared(2),/test/);
 await invoke("share-ruser",{server:1,customer:admin});assert.equal(svc.shared(2),"");
 await invoke("upgrade",{server:1,plan:1});
 assert.throws(()=>svc.request(2,1,1));
 await invoke("lockdown",{enabled:true});
 assert.match(await fire("vps:home",did,false,true),/paused/);
 await invoke("lockdown",{enabled:false});
 await invoke("schedule",{server:1,minutes:30});
 run("UPDATE bot_restarts SET due=0");await svc.poll();
 assert.equal(calls.length,1);
 run("INSERT INTO audit_logs VALUES(1,'login',1)");
 for(let i=0;i<9;i++)await svc.poll();
 assert.equal(sent.filter(x=>x[0]==="security").length,1);
 assert.equal(dms.filter(x=>x[1].includes("disk")).length,1);
 assert(dms.some(x=>x[1].includes("login")));
 assert.match(await invoke("graph",{server:1}),/10 samples/);
 run("UPDATE servers SET user_id=2");run("UPDATE bot_restarts SET due=0");
 await svc.poll();assert.equal(calls.length,1);
 console.log("PASS bot access, private controls, orders, invoices, lockdown, monitoring, schedules and ownership changes");
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>db.close());
