"use strict";
const {check,safe,gb,pct}=require("./commands");
const int=(name,description,min_value=1,max_value=1000000)=>({type:4,name,description,required:true,min_value,max_value});
const text=(name,description)=>({type:3,name,description,required:true,max_length:60});
const server=int("server","VPS ID",1,2147483647),plan=int("plan","Plan ID"),order=int("order","Order ID");
const customer={name:"customer",description:"Linked customer",type:6,required:true};
const snapshot=text("snapshot","Snapshot label, letters, numbers and dashes");
const ops={
 "create-plan":[text("name","Plan name"),int("cores","vCPUs",1,256),int("memory","RAM MiB",128),int("disk","Disk GiB"),int("inr","Price in INR",0),int("days","Term in days",1,36500)],
 plans:[],stock:[],order:[customer,plan],upgrade:[server,plan],orders:[],approve:[order],decline:[order],invoice:[order],
 snapshot:[server,snapshot],restore:[server,snapshot],clone:[server,text("name","New VPS name"),int("vmid","New Proxmox VMID",100,999999999)],
 migrate:[server,text("target","Online node in the same Proxmox cluster")],
 schedule:[server,int("minutes","Restart interval in minutes, zero cancels",0,525600)],rebuild:[server],
 lockdown:[{name:"enabled",description:"Pause customer bot controls",required:true,type:5}],
 "share-user":[server,customer],"share-ruser":[server,customer],"generate-password":[],
 "admin-list":[],"admin-add":[customer],"admin-remove":[customer],"restart-vps":[server],
 "myvps":[],"serverstats":[],"vps-stats":[server],"vps-logs":[server],"suspension-logs":[],
 graph:[server],usage:[server],manage:[server],invite:[customer],ping:[],uptime:[],live:[],"backup-db":[]
};
const defs=Object.entries(ops).map(([name,options])=>({name,description:"Hosting · "+name.replaceAll("-"," "),options,default_member_permissions:"0"}));
function services(ctx){
 const {db,get,all,run,settings,log,dm,send,metrics,active,endpoint,getNode,ensure,pve}=ctx;
 db.exec(`
 CREATE TABLE IF NOT EXISTS bot_plans(id INTEGER PRIMARY KEY,guild TEXT,name TEXT,cores INTEGER,memory INTEGER,disk INTEGER,inr INTEGER,days INTEGER, UNIQUE(guild,name));
 CREATE TABLE IF NOT EXISTS bot_orders(id INTEGER PRIMARY KEY,guild TEXT,owner INTEGER,plan INTEGER,server INTEGER,state TEXT,created TEXT DEFAULT CURRENT_TIMESTAMP);
 CREATE UNIQUE INDEX IF NOT EXISTS bot_pending ON bot_orders(guild,owner,plan,ifnull(server,0)) WHERE state='pending';
 CREATE TABLE IF NOT EXISTS bot_restarts(server INTEGER PRIMARY KEY,guild TEXT,owner INTEGER,actor INTEGER,minutes INTEGER,due INTEGER);
 CREATE TABLE IF NOT EXISTS bot_samples(server INTEGER,owner INTEGER,at INTEGER,cpu REAL,ram REAL,disk REAL,rx INTEGER,tx INTEGER,status TEXT);
 CREATE INDEX IF NOT EXISTS bot_history ON bot_samples(server,owner,at);
 CREATE TABLE IF NOT EXISTS bot_access(guild TEXT,account INTEGER,PRIMARY KEY(guild,account));
 CREATE TABLE IF NOT EXISTS bot_share(guild TEXT,server INTEGER,owner INTEGER,viewer INTEGER,PRIMARY KEY(guild,server,viewer));
 CREATE TABLE IF NOT EXISTS bot_flags(key TEXT PRIMARY KEY,value TEXT);`);
 const flag=k=>get("SELECT value FROM bot_flags WHERE key=?",settings().guild+"/"+k)?.value;
 const set=(k,v)=>run("INSERT OR REPLACE INTO bot_flags VALUES(?,?)",settings().guild+"/"+k,String(v));
 const locked=()=>flag("lock")==="1";
 const plans=()=>all("SELECT * FROM bot_plans WHERE guild=? ORDER BY id DESC LIMIT 25",settings().guild);
 const describe=p=>"#"+p.id+" "+safe(p.name)+" · "+p.cores+" CPU / "+p.memory+" MiB / "+p.disk+" GiB · ₹"+p.inr+" / "+p.days+" days";
 const find=id=>get("SELECT * FROM servers WHERE id=?",id);
 function request(owner,plan,server){
   check(get("SELECT id FROM bot_plans WHERE id=? AND guild=?",plan,settings().guild),"Plan unavailable.");
   if(server)check(find(server)?.user_id===owner);
   const r=run("INSERT OR IGNORE INTO bot_orders(guild,owner,plan,server,state) VALUES(?,?,?,?,'pending')",settings().guild,owner,plan,server||null);
   check(r.changes,"This request is already pending.");
   log(owner,"order",String(r.lastInsertRowid));
   send("renewals","Order #"+r.lastInsertRowid+" awaiting review. Use /orders.").catch(()=>{});
   return "Request #"+r.lastInsertRowid+" submitted for approval.";
 }
 function history(s){
   const data=all("SELECT * FROM bot_samples WHERE server=? AND owner=? ORDER BY at DESC LIMIT 60",s.id,s.user_id).reverse();
   const chart=k=>data.map(x=>x[k]==null?"·":"▁▂▃▄▅▆▇█"[Math.max(0,Math.min(7,Math.floor(8*x[k]))) ]).join("");
   const bytes=k=>data.slice(1).reduce((a,x,i)=>a+Math.max(0,(x[k]??0)-(data[i][k]??x[k]??0)),0);
   return data.length?"Last "+data.length+" samples · "+data.filter(x=>x.status==="running").length+" running\nCPU "+chart("cpu")+"\nRAM "+chart("ram")+"\nDisk "+chart("disk")+"\nReceived "+gb(bytes("rx"))+" · Sent "+gb(bytes("tx"))+"\nRecent states: "+data.slice(-12).map(x=>x.status).join(" → "):"Waiting for the first sample.";
 }
 async function backup(){
   const fs=require("node:fs"),path=require("node:path");
   const dir=path.join(path.dirname(db.name),"bot-backups");
   fs.mkdirSync(dir,{recursive:true,mode:0o700});
   const target=path.join(dir,"panel-"+new Date().toISOString().slice(0,10)+".sqlite");
   await db.backup(target+".partial");
   fs.renameSync(target+".partial",target);
   for(const f of fs.readdirSync(dir).filter(x=>/^panel-\d{4}-\d\d-\d\d\.sqlite$/.test(x)).sort().slice(0,-7))fs.unlinkSync(path.join(dir,f));
   set("backup",Date.now());
 }
 async function execute(op,a,u,linked){
   const c=settings(),s=a.server?find(a.server):null;
   if(a.server)check(s,"Unknown VPS.");
   if(op==="generate-password")return require("node:crypto").randomBytes(21).toString("base64url")+"aA7!";
   if(op==="myvps")return all("SELECT id,name FROM servers WHERE user_id=?",u.id).map(x=>"#"+x.id+" "+safe(x.name)).join("\n")||"No VPS assigned.";
   if(op==="admin-list")return all("SELECT account FROM bot_access WHERE guild=?",c.guild).map(x=>"Staff account #"+x.account).join("\n")||"No additional staff.";
   if(op==="admin-add"||op==="admin-remove"){
     check(c.mainAdmin===u.discord_id,"Only the configured main admin can delegate staff commands.");
     const who=linked(a.customer);
     check(who.role!=="admin","Panel administrators already have admin access.");
     run(op==="admin-add"?"INSERT OR IGNORE INTO bot_access VALUES(?,?)":"DELETE FROM bot_access WHERE guild=? AND account=?",c.guild,who.id);
     return "Updated staff access for "+safe(who.username)+". Requires Discord Administrator and allowed staff commands.";
   }
   if(op==="share-user"||op==="share-ruser"){
     const who=linked(a.customer);
     if(op==="share-ruser")run("DELETE FROM bot_share WHERE guild=? AND server=? AND viewer=?",c.guild,s.id,who.id);
     else{
       run("INSERT OR REPLACE INTO bot_share VALUES(?,?,?,?)",c.guild,s.id,s.user_id,who.id);
       await dm(who.id,"Read-only resource history shared for VPS #"+s.id+". Use Shared stats.");
     }
     return "Updated read-only sharing for "+safe(who.username);
   }
   if(op==="restart-vps"){
     check(!s.is_suspended&&!(Date.parse(s.expires_at)<=Date.now()),"Suspended or expired.");
     await ctx.action(u,"action",s,{action:"reboot"});return "Restart requested.";
   }
   if(op==="vps-logs"||op==="suspension-logs"){
     return all("SELECT created_at,action,user_id FROM audit_logs WHERE "+(s?"detail LIKE ?":"action LIKE ?")+" ORDER BY id DESC LIMIT 20",s?"%:"+s.vmid+"%":"%suspend%").map(x=>x.created_at+" · "+safe(x.action)+" · "+x.user_id).join("\n")||"No matching events.";
   }
   if(op==="ping")return "Gateway "+ctx.client().ws.ping+" ms";
   if(op==="uptime")return Math.floor(process.uptime()/60)+" minutes online";
   if(op==="live"||op==="serverstats")return (await ctx.nodes()).map(n=>n.line).join("\n");
   if(op==="backup-db"){await backup();return "Panel database backed up on host.";}
   if(op==="invite"){check(c.dms,"Enable customer DMs first.");await dm(linked(a.customer).id,"Your private VPS controls");return "Dashboard sent.";}
   if(op==="lockdown"){set("lock",Number(a.enabled));return locked()?"Customer bot actions paused.":"Customer bot actions enabled.";}
   if(op==="create-plan"){
     check(a.name.trim(),"Enter a plan name.");
     run("INSERT INTO bot_plans(guild,name,cores,memory,disk,inr,days) VALUES(?,?,?,?,?,?,?)",c.guild,a.name.trim(),a.cores,a.memory,a.disk,a.inr,a.days);
     return "Created "+safe(a.name);
   }
   if(op==="plans")return plans().map(describe).join("\n")||"Create a plan first.";
   if(op==="stock")return all("SELECT * FROM nodes WHERE kind='normal' AND enabled=1 AND maintenance=0").map(n=>{
     const h=active(n.id)?.host;if(!h)return safe(n.name)+" · offline";
     const list=all("SELECT lxd FROM servers WHERE node_id=? AND lxd IS NOT NULL",n.id).map(x=>JSON.parse(x.lxd));
     const caps=JSON.parse(n.caps||"{}");
     const left=(k,total,free)=>Math.max(0,Math.floor(Math.min(free,Math.min(total,caps[k]||total)-list.reduce((a,x)=>a+Number(x[k]||0),0))))||0;
     return safe(n.name)+" · "+left("cores",h.cpus,h.cpus)+" cores · "+left("memory",h.maxmem/2**20,h.freeRam/2**20)+" MiB · "+left("disk",h.maxdisk/2**30,h.freeDisk/2**30)+" GiB";
   }).join("\n")||"No active Normal Nodes.";
   if(op==="order"||op==="upgrade")return request(s?s.user_id:linked(a.customer).id,a.plan,s?.id);
   if(op==="orders")return all("SELECT * FROM bot_orders WHERE guild=? ORDER BY id DESC LIMIT 40",c.guild).map(o=>"#"+o.id+" · account "+o.owner+" · plan "+o.plan+(o.server?" · upgrade #"+o.server:"")+" · "+o.state).join("\n")||"No orders.";
   if(a.order){
     const o=get("SELECT * FROM bot_orders WHERE guild=? AND id=?",c.guild,a.order);
     check(o,"Order not found.");
     const p=get("SELECT * FROM bot_plans WHERE id=?",o.plan);
     if(op==="invoice"){
       check(o.state==="approved","Approve the order first.");
       const bill=safe(c.brand)+" · Invoice #"+o.id+"\nOrdered "+o.created+" UTC · Account #"+o.owner+"\n"+describe(p)+"\nAmount due ₹"+p.inr;
       await dm(o.owner,bill,o.server);return bill;
     }
     if(o.server)check(find(o.server)?.user_id===o.owner,"Ownership changed.");
     const state=op==="approve"?"approved":"declined";
     check(run("UPDATE bot_orders SET state=? WHERE id=? AND state='pending'",state,o.id).changes,"Already reviewed.");
     await dm(o.owner,"Order #"+o.id+" "+state,o.server).catch(()=>{});
     return "Order "+state+" · "+describe(p)+(state==="approved"?"\nFulfil separately with "+(o.server?"/add-resources":"/create")+".":"");
   }
   if(op==="usage"||op==="graph"||op==="vps-stats")return history(s);
   if(op==="manage"){
     const m=await metrics(s);
     return safe(s.name)+" · "+m.status+" · CPU "+pct(m.cpu)+" · RAM "+gb(m.mem)+" · disk "+gb(m.disk)+"\n"+history(s);
   }
   if(op==="schedule"){
     if(!a.minutes)run("DELETE FROM bot_restarts WHERE server=?",s.id);
     else run("INSERT OR REPLACE INTO bot_restarts VALUES(?,?,?,?,?,?)",s.id,c.guild,s.user_id,u.id,a.minutes,Date.now()+60000*a.minutes);
     return a.minutes?"Restart every "+a.minutes+" minutes while bot is online.":"Schedule cancelled.";
   }
   const node=getNode(s.node_id);
   check(node.enabled&&!s.is_suspended&&!(Date.parse(s.expires_at)<=Date.now()),"VPS unavailable.");
   if(a.snapshot)check(/^[a-zA-Z][a-zA-Z0-9-]{0,29}$/.test(a.snapshot),"Invalid snapshot label.");
   if(s.lxd){
     check(op==="snapshot"||op==="restore","Use a Proxmox guest for clone or cluster migration.");
     await ctx.snapshot(s,op,a.snapshot);
     return op+" complete.";
   }
   const origin=await ensure(s,node);
   if(op==="migrate"){
     check(/^[a-zA-Z0-9.-]+$/.test(a.target)&&a.target!==s.pve_node&&(await pve(node,"GET","/nodes")).some(x=>x.node===a.target&&x.status==="online"),"Select another online cluster node.");
   }
   
   if(op==="restore"||op==="migrate")check((await metrics(s)).status==="stopped","Stop this VPS before continuing.");
   check(["restore","snapshot","migrate"].includes(op)&&find(s.id)?.user_id===s.user_id);
   const suffix=op==="restore"?"/snapshot/panel-"+a.snapshot+"/rollback":"/"+op;
   const task=await pve(node,"POST",endpoint(s,suffix),op==="snapshot"?{snapname:"panel-"+a.snapshot}:op==="migrate"?{target:a.target}:{});
   if(op==="migrate"){
     check(await ctx.waitTask(node,origin,task,480,true),"Check Proxmox task status.");
     run("UPDATE servers SET pve_node=? WHERE id=? AND vmid=? AND node_id=?",a.target,s.id,s.vmid,s.node_id);
     return "Migrated to "+safe(a.target);
   }
   return "Proxmox task submitted. Verify completion in Tasks. "+safe(task);
 }
 let busy=false;
 async function poll(){
   const c=settings(),now=Date.now();
   if(busy||!c.enabled||!ctx.client()?.isReady()||!ctx.client().guilds.cache.get(c.guild))return;
   busy=true;
   try{
     const cursor=flag("login");
     const last=get("SELECT max(id) id FROM audit_logs").id||0;
     if(cursor!=null&&c.dms)for(const e of all("SELECT id,user_id FROM audit_logs WHERE id>? AND id<=? AND action IN ('login','2fa.login_success','2fa.backup_code_login')",Number(cursor),last))
       await dm(e.user_id,"New panel login. If this was unexpected, review your account security.").catch(()=>{});
     set("login",last);
     if(c.backups&&now-Number(flag("backup")||0)>86400000)await backup().catch(()=>ctx.problem("Database backup failed."));
     run("DELETE FROM bot_samples WHERE at<?",now-86400000*7);
     for(const s of all("SELECT * FROM servers")){
       if(settings()!==c)return;
       try{
         const m=await metrics(s).catch(()=>({status:"unknown"}));
         const cpu=Number.isFinite(m.cpu)?m.cpu:null,ram=m.maxmem?m.mem/m.maxmem:null,disk=m.maxdisk?m.disk/m.maxdisk:null;
         run("INSERT INTO bot_samples VALUES(?,?,?,?,?,?,?,?,?)",s.id,s.user_id,now,cpu,ram,disk,m.netin??null,m.netout??null,m.status||"unknown");
         const key="guest/"+s.id+"/"+s.user_id;
         const high=cpu*100>=c.cpu||ram*100>=c.ram;
         const streak=cpu>=0.95?Number(flag(key+"cpu")||0)+1:0;
         set(key+"cpu",streak);
         if(streak===10)await send("security","#"+s.id+" sustained high CPU for 10 samples. Possible mining or legitimate workload. Review manually.");
         if(high&&flag(key+"high")!=="1")await send("alerts","#"+s.id+" high usage · CPU "+pct(cpu)+" · RAM "+pct(ram));
         set(key+"high",Number(high));
         if(disk>=0.9&&flag(key+"disk")!=="1"){
           await send("alerts","#"+s.id+" disk "+pct(disk));
           await dm(s.user_id,"VPS #"+s.id+" disk usage reached "+pct(disk),s.id);
         }
         set(key+"disk",Number(disk>=0.9));
         const job=get("SELECT * FROM bot_restarts WHERE server=? AND guild=? AND due<=?",s.id,c.guild,now);
         if(job){
           const actor=get("SELECT * FROM users WHERE active=1 AND role='admin' AND id=?",job.actor);
           if(!actor||job.owner!==s.user_id){run("DELETE FROM bot_restarts WHERE server=?",s.id);continue;}
           run("UPDATE bot_restarts SET due=? WHERE server=?",now+job.minutes*60000,s.id);
           if(!locked()&&!s.is_suspended&&m.status==="running"&&!(Date.parse(s.expires_at)<=now)&&settings()===c){
             const member=await ctx.client().guilds.cache.get(c.guild).members.fetch({user:actor.discord_id,force:true});
             if(!member.permissions.has(8n)||c.adminRole&&actor.discord_id!==c.mainAdmin&&!member.roles.cache.has(c.adminRole)||find(s.id)?.user_id!==job.owner)continue;
             await ctx.action(actor,"action",s,{action:"reboot"});
             log(actor.id,"scheduled_restart",s.id);
           }
         }
       }catch{ctx.problem("Check monitoring and scheduled actions for #"+s.id);}
     }
   }finally{busy=false;}
 }
 const staff=id=>!!get("SELECT 1 FROM bot_access WHERE guild=? AND account=?",settings().guild,id);
 const shared=id=>all("SELECT s.* FROM servers s JOIN bot_share b ON b.server=s.id AND s.user_id=b.owner WHERE b.guild=? AND b.viewer=? LIMIT 8",settings().guild,id).map(s=>"#"+s.id+" "+safe(s.name)+"\n"+history(s)).join("\n");
 return {execute,poll,locked,plans,request,describe,staff,shared,history};
}
module.exports={services,defs};
