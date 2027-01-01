"use strict";
const {commands,controls,names,check,PublicError,safe,pct,gb}=require("./commands");
const monitor=require("./monitor");
const review=require("./review");

const channels=["logs","nodeLog","alerts","expiry","security","renewals","maintenance","status"];
const roles=["adminRole","staffRole","customerRole","premiumRole","resellerRole"];
const delegated=["list","search","user","nodes","resources","templates","suspend","unsuspend","renew"];
const defaults={enabled:false,guild:"",mainAdmin:"",url:"",brand:"VPS panel",color:"#5865F2",dms:true,backups:false,
  hours:[168,72,24,1],cpu:90,ram:90,disk:90,disabled:[],staff:[],premium:[],resellers:[],
  ...Object.fromEntries([...channels,...roles].map(k=>[k,""]))};
function validate(data){
  const c={...defaults};
  for(const k of Object.keys(c))if(data[k]!==undefined)c[k]=data[k];
  check(typeof c.enabled==="boolean"&&typeof c.dms==="boolean"&&typeof c.backups==="boolean","Invalid switch");
  for(const k of ["guild","mainAdmin",...channels,...roles])check(typeof c[k]==="string"&&(!c[k]||/^\d{17,20}$/.test(c[k])), "Invalid Discord ID for "+k);
  const selected=roles.map(k=>c[k]).filter(Boolean);
  check(new Set(selected).size===selected.length&&!selected.includes(c.guild),"Use separate roles, never everyone.");
  if(c.url){
    let address;
    try {address=new URL(c.url);} catch{}
    check(address?.protocol==="https:" && address.origin===c.url.replace(/\/$/,""),"Use the public HTTPS origin without a path.");
    c.url=address.origin;
  }
  check(!c.enabled||c.guild&&c.url,"Enter a Discord server ID and HTTPS panel URL.");
  check(typeof c.brand==="string" && c.brand.trim() && c.brand.length<=60 && /^#[a-f0-9]{6}$/i.test(c.color),"Check branding and color.");
  for(const [k,allowed] of [["disabled",names],["staff",delegated]])
    check(Array.isArray(c[k])&&c[k].every(x=>allowed.includes(x)),"Unknown permission");
  for(const k of ["premium","resellers","hours"])
    check(Array.isArray(c[k])&&c[k].every(x=>Number.isSafeInteger(x)&&x>0),"Use positive numbers for "+k);
  for(const k of ["cpu","ram","disk"])check(Number.isInteger(c[k])&&c[k]>0&&c[k]<=100,"Thresholds must be 1–100.");
  return c;
}
function install({app,db,snapshot,eligibleImages,waitTask,admin,auth,pageAdmin,audit,progress,active,actions,token:envToken,encrypt,decrypt,getNode,pve,ensure,endpoint}){
  const get=(sql,...a)=>db.prepare(sql).get(...a);
  const all=(sql,...a)=>db.prepare(sql).all(...a);
  const run=(sql,...a)=>db.prepare(sql).run(...a);
  db.exec(`CREATE TABLE IF NOT EXISTS discord_state(name TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE IF NOT EXISTS discord_renewals(id INTEGER PRIMARY KEY,server INTEGER REFERENCES servers(id) ON DELETE CASCADE,
      owner INTEGER REFERENCES users(id) ON DELETE CASCADE,state TEXT,created TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE UNIQUE INDEX IF NOT EXISTS discord_open ON discord_renewals(server,owner) WHERE state='open'`);
  let cfg=validate(JSON.parse(get("SELECT value FROM discord_state WHERE name='botV2'")?.value||"{}"));
  function token(){
    const secret=get("SELECT value FROM discord_state WHERE name='botV2Token'")?.value;
    if(!secret)return "";
    try{return decrypt(secret);}catch{return "";}
  }
  async function discordGet(path,key){
    let response;
    try{
      response=await fetch("https://discord.com/api/v10"+path,{
        headers:{Authorization:"Bot "+key},redirect:"error",signal:AbortSignal.timeout(10000)
      });
    }catch{check(false,"Cannot reach Discord. Check the panel network and retry.");}
    check(response.status!==401,"Invalid token. Copy the bot token from the Bot tab.");
    check(response.status!==429,"Discord is busy. Wait a minute and retry.");
    check(response.ok,"Cannot access this server. Invite the bot and check again.");
    return response.json();
  }
  let client,err="",retry,attempt=0,ready=false;
  const settings=()=>cfg;
  function problem(msg){err=msg;}
  function guild(){return client?.guilds.cache.get(cfg.guild);}
  async function send(field,content,id){
    if(!cfg.enabled||!client?.isReady()||!cfg[field])return;
    const dest=await guild()?.channels.fetch(cfg[field]);
    if(!dest?.isTextBased()||dest.guildId!==cfg.guild)throw Error("Wrong channel");
    const packet={content:String(content).slice(0,1990),allowedMentions:{parse:[]}};
    return id?dest.messages.edit(id,packet):dest.send(packet);
  }
  function log(actor,op,detail){
    audit(actor,"discord_"+op,detail,null);
    const field=op==="denied"?"security":["renew","suspend","unsuspend"].includes(op)?"expiry":"logs";
    send(field,"Discord · "+safe(op)+" · actor "+(actor||"unlinked")+" · "+safe(detail)).catch(()=>problem("Check log channel permissions."));
  }
  async function dm(userId,message,serverId){
    if(!cfg.dms||!client?.isReady())return;
    const u=get("SELECT discord_id FROM users WHERE id=? AND active=1",userId);
    if(!u?.discord_id||bot.linked(u.discord_id).id!==userId)return;
    if(serverId&&!get("SELECT id FROM servers WHERE id=? AND user_id=?",serverId,userId))return;
    await client.users.send(u.discord_id,{content:message,allowedMentions:{parse:[]},components:[{type:1,components:[
      {type:2,style:1,label:"Manage VPS",custom_id:"vps:home"},
      {type:2,style:2,label:"Plans",custom_id:"vps:plans"},
      {type:2,style:2,label:"Shared stats",custom_id:"vps:shared"},
      {type:2,style:5,label:"Account",url:cfg.url+"/profile"}]}]});
  }
  async function metrics(s){
    const n=getNode(s.node_id);
    await ensure(s,n);
    return pve(n,"GET",endpoint(s,"/status/current"));
  }
  async function nodes(){
    const records=all("SELECT id,name,maintenance FROM nodes WHERE enabled=1");
    return Promise.all(records.map(async row=>{
      let list=[];
      try {list=await pve(getNode(row.id),"GET","/nodes",undefined,{timeout:6000});}catch{}
      const up=(list||[]).filter(n=>n.status==="online");
      const sum=k=>up.reduce((a,x)=>a+Number(x[k]||0),0);
      const cpu=sum("cpu")/up.length,ram=sum("mem")/sum("maxmem"),disk=sum("disk")/sum("maxdisk");
      const count=get("SELECT count(*) n FROM servers WHERE node_id=?",row.id).n;
      return {...row,cpu,ram,disk,online:!!up.length,line:"#"+row.id+" "+safe(row.name)+(row.maintenance?" · maintenance":"")+
        (up.length?" · online · CPU "+pct(cpu)+" · RAM "+gb(sum("mem"))+"/"+gb(sum("maxmem"))+" · disk "+pct(disk):" · offline")+" · "+count+" assigned"};
    }));
  }
  async function action(user,op,server,body){
    check(["action","suspend","unsuspend","renew"].includes(op));
    if(op==="action")check((server.user_id===user.id||user.role==="admin") && ["start","stop","reboot"].includes(body.action));
    else check(user.role==="admin"&&!user.staffOnly||user.staffOnly&&cfg.staff.includes(op));
    const req={user,params:{id:server.id},body,ip:"discord",query:{}};
    let code=200,result;
    const res={status(n){code=n;return this;},json(value){result=value;}};
    const delegated = user.staffOnly && op!=="action" ? get("SELECT * FROM servers WHERE id=? AND user_id=?",server.id,server.user_id) : null;
    if(user.staffOnly)check(delegated);
    await actions[op](req,res,e=>{throw e;},delegated);
    check(code<300 && result?.ok,"Panel rejected this operation. Check the server in the panel.");
  }
  function images(nodeId,options){
    if(eligibleImages) return [...new Set(eligibleImages(nodeId,options))].filter(x=>x.length<=80).sort();
    const list=all("SELECT id FROM nodes WHERE kind='normal' AND enabled=1 AND maintenance=0");
    return [...new Set(list.filter(x=>!nodeId || x.id===nodeId)
      .flatMap(x=>(options?.kind==="vm"?active(x.id)?.vmImages:active(x.id)?.images)||[]))].filter(x=>x.length<=80).sort();
  }
  const ctx={get,all,run,images,active,settings,log,channel:send,send,dm,metrics,nodes,action,client:()=>client,problem};
  const reviews=review({...ctx,progress,linked:id=>bot.linked(id)});
  const extra=require("./services");
  const services=extra.services({...ctx,db,active,snapshot,waitTask,pve,getNode,endpoint,ensure});
  const bot=controls({...ctx,services,review:reviews.create});
  const scan=monitor(ctx);
  const tick=()=>Promise.all([scan(),services.poll()]).catch(()=>problem("Could not refresh monitoring. Check configured channels."));
  setInterval(tick,60000).unref();
  async function sync(){
    const g=guild();
    check(ready&&g,"Bot disconnected or missing from this server.");
    // Keep other guild commands belonging to this application.
    const existing=await g.commands.fetch();
    const defs=commands(cfg);
    for(const def of defs){
      if(guild()!==g)return;
      await g.commands.create(def);
    }
    for(const cmd of existing.values())if(commands({...cfg,disabled:[]}).some(d=>d.name===cmd.name)
      &&cmd.type===1&&!defs.some(d=>d.name===cmd.name))await cmd.delete();
  }
  function connect(){
    clearTimeout(retry);
    const current=++attempt;
    const previous=client;
    client=null;ready=false;err="";
    previous?.destroy().catch(()=>{});
    bot.reset();reviews.reset();
    if(!cfg.enabled)return;
    if(!token()){err="Enter a bot token above and reconnect.";return;}
    const {Client,Events,GatewayIntentBits}=require("discord.js");
    const instance=client=new Client({intents:[GatewayIntentBits.Guilds],allowedMentions:{parse:[]}});
    instance.on(Events.Error,()=>problem("Discord connection error."));
    instance.on(Events.InteractionCreate,i=>{
      if(current===attempt)bot.handle(i).catch(()=>problem("Interaction failed."));
    });
    instance.once(Events.ClientReady,async()=>{
      if(current!==attempt)return;
      ready=true;
      instance.user.setActivity(cfg.brand);
      if(!guild())return problem("The bot is not installed in the configured server.");
      try{await sync();}catch{problem("Could not synchronize slash commands.");}
      tick();
    });
    instance.login(token()).catch(()=>{
      if(current!==attempt)return;
      problem("Login failed. Check the bot token and connectivity.");
      retry=setTimeout(connect,120000);retry.unref();
    });
  }
  function status(){
    return {config:cfg,available:names,delegated,connected:!!(client?.isReady()&&guild()),configured:!!token(),error:err,
      requests:all("SELECT r.id,r.server,r.created,u.username,s.name FROM discord_renewals r JOIN users u ON r.owner=u.id JOIN servers s ON s.id=r.server AND s.user_id=r.owner WHERE r.state='open' ORDER BY r.id DESC LIMIT 100")};
  }
  const base="/api/admin/discord-management";
  const guard=fn=>async(req,res)=>{
    try{
      check(!req.apiKey && req.session?.user,"Sign in to the website.");
      res.json(await fn(req));
    }catch(e){res.status(400).json({error:e instanceof PublicError?e.message:"Discord operation failed. Check configuration and bot permissions."});}
  };
  app.get("/admin/discord",pageAdmin,(req,res)=>{
    res.set("Cache-Control","no-store").render("admin/discord",{csrf:req.session.csrf});
  });
  app.get(base,auth,admin,guard(status));
  app.post(base,auth,admin,guard(async req=>{
    const {op}=req.body;
    if(["inspect","options","connect"].includes(op)){
      const supplied=req.body.botToken;
      check(typeof supplied==="string"&&supplied.length<=512,"Invalid bot token.");
      const key=supplied.trim()||token();
      check(key&&/^[\w.-]+$/.test(key),"Paste your Discord bot token first.");
      const version=attempt;
      const botUser=await discordGet("/users/@me",key);
      check(botUser.bot&&/^\d{17,20}$/.test(botUser.id),"Use a Discord bot token.");
      if(op==="inspect"){
        const guilds=await discordGet("/users/@me/guilds?limit=200",key);
        return {id:botUser.id,name:botUser.username,guilds:guilds.map(g=>({id:g.id,name:g.name}))};
      }
      if(op==="options"){
        check(/^\d{17,20}$/.test(req.body.guild),"Choose a Discord server.");
        const prefix="/guilds/"+req.body.guild;
        const [roles,channels]=await Promise.all([discordGet(prefix+"/roles",key),discordGet(prefix+"/channels",key)]);
        const entry=x=>({id:x.id,name:x.name});
        return {roles:roles.filter(x=>x.id!==req.body.guild&&!x.managed).map(entry),channels:channels.filter(x=>x.type===0).map(entry)};
      }
      const next=validate({...cfg,enabled:true,guild:req.body.guild,url:req.body.url,
        mainAdmin:req.body.mainAdmin??cfg.mainAdmin,adminRole:req.body.adminRole??cfg.adminRole,logs:req.body.logs??cfg.logs});
      const server=await discordGet("/guilds/"+next.guild,key);
      check(server.id===next.guild&&version===attempt,"Settings changed. Refresh and try again.");
      db.transaction(()=>{
        if(supplied.trim())run("INSERT OR REPLACE INTO discord_state VALUES('botV2Token',?)",encrypt(key));
        run("INSERT OR REPLACE INTO discord_state VALUES('botV2',?)",JSON.stringify(next));
      })();
      cfg=next;connect();
    }else if(op==="save"){
      const next=validate(req.body.config);
      check(!next.enabled||token(),"Connect a bot above first.");
      run("INSERT OR REPLACE INTO discord_state VALUES('botV2',?)",JSON.stringify(next));
      cfg=next;connect();
    }else if(op==="sync"){await sync();err="";}
    else if(op==="test"){
      check(client?.isReady()&&cfg.logs,"Connect the bot and set a VPS log channel first.");
      await send("logs","VPS panel test · bot connected.");
    }else if(op==="review"||op==="accept"){
      if(cfg.adminRole&&req.user.discord_id!==cfg.mainAdmin){
        const member=await guild()?.members.fetch({user:req.user.discord_id,force:true});
        check(member?.roles.cache.has(cfg.adminRole),"Administrator role required.");
      }
      const task=reviews.resolve(req.body.token,req.user,op==="accept");
      if(op==="accept")log(req.user.id,"approved",task.op);
      return task;
    }else if(op==="decline"||op==="approve"){
      const record=get("SELECT r.* FROM discord_renewals r JOIN servers s ON s.id=r.server AND s.user_id=r.owner WHERE r.id=? AND r.state='open'",req.body.id);
      check(record,"Request closed or owner changed.");
      if(op==="approve"){
        check(Number.isInteger(req.body.days)&&req.body.days>0&&req.body.days<=36500,"Invalid number of days.");
        await action(req.user,"renew",{id:record.server},{days:req.body.days,auto_unsuspend:false});
      }
      run("UPDATE discord_renewals SET state=? WHERE id=?",op,record.id);
    }else check(false,"Unknown action");
    audit(req.user.id,"discord_settings_"+op,"Discord management",req);
    return status();
  }));
  setImmediate(()=>{try{connect();}catch{problem("Bot failed to start.");}});
}
module.exports={install,validate};

