"use strict";
const {randomBytes}=require("node:crypto");
const customer = "dashboard list start stop restart status stats network ports expiry renew console reinstall".split(" ");
const admin = "create delete suspend unsuspend renew transfer resize list search user nodes maintenance resources templates logs kvm-status vm-console vm-snapshot vm-reinstall vm-resources vm-migrate".split(" ");
const other = ["account","link","unlink","help"];
const names = [...customer.map(x=>"vps."+x),...admin.map(x=>"admin."+x),...other];
const id = (name,description,required=true) => ({name,description,required,type:4,min_value:1});
const server = {...id("server","Panel server ID"),autocomplete:true};
const member = {type:6,name:"customer",description:"Linked Discord member",required:true};
const size = [id("cores","CPU cores",false),id("memory","RAM in MiB",false),id("disk","Total disk in GiB",false)];
const days = { ...id("days","Duration in days"), max_value:36500 };
const text = (name,description,required=true)=>({name,description,type:3,required,max_length:80});
const aliases={"create-kvm":"create","create-lxc":"create","kvm-status":"kvm-status","vm-console":"vm-console","vm-snapshot":"vm-snapshot","vm-reinstall":"vm-reinstall","vm-resources":"vm-resources","vm-migrate":"vm-migrate","create":"create","add-resources":"resize","suspend-vps":"suspend","unsuspend-vps":"unsuspend","delete-vps":"delete","transfer-vps":"transfer","list-all":"list","renew-vps":"renew","audit-log":"logs","node":"nodes","userinfo":"user"};
const params = {
  create:[member,text("name","Hostname"),{...id("template","Choose a saved template or supply an LXD image",false),autocomplete:true},
    {...text("image","LXD image instead of template",false),autocomplete:true},{...days,required:false},
    {...id("node","Optional LXD node override",false),autocomplete:true},...size,id("plan","Use a saved plan ID",false),{...id("swap","Swap MiB",false),min_value:0},id("rate","LXD network limit in Mbit/s",false),
    {name:"auto_renew",description:"LXD only, requires a positive duration",type:5,required:false}],
  "vm-console":[server],"vm-snapshot":[server],"vm-reinstall":[server],"vm-resources":[server],"vm-migrate":[server],
  delete:[server], suspend:[server,text("reason","Reason",false)],unsuspend:[server],
  renew:[server,days],transfer:[server,member],resize:[server,...size,id("plan","Use a saved plan ID",false)],
  search:[text("query","Name or panel server ID")],user:[member],
  maintenance:[{...id("node","Normal Node ID"),autocomplete:true},{name:"enabled",description:"Pause new deployments",type:5,required:true}]
};
function commands(cfg){
  const enabled=x=>!cfg.disabled.includes(x);
  const group=(name,items)=>({name,description:name==="admin"?"Manage hosting":"Manage your VPSs",
    ...(name==="admin"?{default_member_permissions:"0"}:{}),
    options:items.filter(k=>enabled(name+"."+k)).map(k=>({
      name:k,type:1,description:name==="vps"?"VPS "+k:"Hosting "+k,
      options:name==="admin"?(params[k]||[]):k==="list"?[]:[{...server,required:k!=="dashboard"}]
    }))});
  return [group("vps",customer),group("admin",admin)].filter(g=>g.options.length)
    .concat(other.filter(enabled).map(name=>({name,description:"Hosting panel "+name})))
    .concat(Object.entries(aliases).filter(([,op])=>enabled("admin."+op)).map(([name,op])=>({name,description:"Hosting "+op,options:params[op]||[]})))
    .concat(require("./services").defs)
    .map(d=>({...d,default_member_permissions:"0",dm_permission:false}));
}
const uid=()=>randomBytes(16).toString("hex");
const row=(...components)=>({type:1,components});
const link=(label,url)=>({type:2,style:5,label,url});
const safe=x=>String(x??"").replace(/[\r\n@*_~`<>|\\]/g," ").slice(0,95);
const gb=x=>Number.isFinite(x)?(x/1073741824).toFixed(2)+" GiB":"—";
const pct=x=>Number.isFinite(x)?Math.round(x*100)+"%":"—";
const expiry=s=>s.expires_at?"<t:"+Math.floor(Date.parse(s.expires_at)/1000)+":R>":"Lifetime";
class PublicError extends Error {}
function check(condition,message="Access denied.") { if(!condition) throw new PublicError(message); }
function controls(ctx){
  const {get,all,run,settings,log,channel,metrics,action,review}=ctx;
  const tickets=new Map(), cooldown=new Map();
  function reset(){ tickets.clear();cooldown.clear(); }
  function linked(did){
    const rows=all("SELECT id,username,role,active,discord_id FROM users WHERE discord_id=?",did);
    check(rows.length===1 && rows[0].active,"Link a single active account from your panel profile.");
    return rows[0];
  }
  function permit(i,key){
    const c=settings();
    check(c.enabled);
    if(i.guildId){
      check(i.guildId===c.guild && i.memberPermissions?.has(8n),"Administrator permission required.");
    }else{
      check(!i.isChatInputCommand()&&c.dms&&key.startsWith("vps.")&&!ctx.services.locked(),"Customer controls are paused.");
    }
    if(key.startsWith("service.")){
      const actor=linked(i.user.id);
      check(i.guildId && actor.role==="admin" && (!c.adminRole||i.user.id===c.mainAdmin||i.member.roles.cache.has(c.adminRole)));
      return actor;
    }
    check(names.includes(key) && !c.disabled.includes(key),"This command is disabled.");
    if(["help","link"].includes(key))return null;
    const u=linked(i.user.id);
    if(key.startsWith("admin.")){
      const role=r=>!!r && (i.member?.roles?.cache?.has(r) || (Array.isArray(i.member?.roles) && i.member.roles.includes(r)));
      const privileged=u.role==="admin" && (!c.adminRole || i.user.id===c.mainAdmin || role(c.adminRole));
      const staff=(role(c.staffRole)||ctx.services?.staff(u.id))&&c.staff.includes(key.slice(6));
      check(privileged || staff);
      u.staffOnly=!privileged;
    }
    return u;
  }
  function owned(u,n,isAdmin=false){
    const s=get("SELECT s.*,n.name node_name,n.location,n.enabled FROM servers s JOIN nodes n ON s.node_id=n.id WHERE s.id=?",n);
    check(s && (isAdmin || s.user_id===u.id),"VPS unavailable or ownership changed.");
    return s;
  }
  async function suggest(i){
    try {
      const key=Object.hasOwn(aliases,i.commandName)?"admin."+aliases[i.commandName]:i.commandName+"."+i.options.getSubcommand(false);
      const u=permit(i,key),field=i.options.getFocused(true);
      const kind=i.commandName==="create-kvm"?"vm":i.commandName==="create-lxc"?"container":undefined;
      if(kind || key.startsWith("admin.vm-") || key==="admin.kvm-status")check(!u.staffOnly);
      const query=String(field.value).toLowerCase();
      let choices=[];
      if(field.name==="server"){
        const admin=key.startsWith("admin.");
        const rows=all("SELECT id,name FROM servers WHERE (?=1 OR user_id=?) AND (instr(lower(name),?) OR CAST(id AS TEXT) LIKE ?) ORDER BY id LIMIT 25",admin?1:0,u.id,query,query+"%");
        choices=rows.map(x=>({name:("#"+x.id+" "+safe(x.name)).slice(0,100),value:x.id}));
      } else if(key.startsWith("admin.")){
        if(field.name==="image"){
          const plan=i.options.getInteger("plan");
          const specs=plan ? get("SELECT cores,memory,disk FROM bot_plans WHERE id=? AND guild=?",plan,settings().guild)
            : Object.fromEntries(["cores","memory","disk"].map(k=>[k,i.options.getInteger(k)]));
          choices=ctx.images(i.options.getInteger("node"),{...specs,kind}).map(x=>({name:x.slice(0,100),value:x}));
        }
        else {
          const items=field.name==="template"?all("SELECT id,name,lxd FROM vm_templates").filter(t=>!kind || t.lxd && (JSON.parse(t.lxd).kind==="vm")===(kind==="vm")):
            all("SELECT id,name,maintenance FROM nodes WHERE kind='normal' AND enabled=1");
          choices=items.map(x=>({name:("#"+x.id+" "+safe(x.name)+(x.maintenance?" · maintenance":"")).slice(0,100),value:x.id}));
        }
        choices=choices.filter(x=>x.name.toLowerCase().includes(query));
      }
      return i.respond(choices.slice(0,25));
    } catch { return i.respond([]); }
  }
  async function handle(i){
    if(i.isAutocomplete?.())return suggest(i);
    if(!i.isChatInputCommand() && !i.isButton() && !i.isStringSelectMenu())return;
    if(!i.isChatInputCommand() && !i.customId.startsWith("vps:"))return;
    const c=settings();
    if(!c.enabled || (i.guildId && i.guildId!==c.guild))return;
    const did=i.user.id, now=Date.now();
    let key="", args={},confirmed=false,owner;
    const respond=(title,body,components=[])=>i.editReply({embeds:[{title:safe(title),description:String(body||"No records").slice(0,4000),
      color:parseInt(c.color.slice(1),16),footer:{text:c.brand}}],components,allowedMentions:{parse:[]}});
    const url=p=>c.url+p;
    const ticket=(k,params={},more={})=>{
      const token=uid();
      tickets.set(token,{did,k,params,until:Date.now()+300000,...more});
      return "vps:"+token;
    };
    const btn=(label,k,params={},style=2,more={})=>({type:2,style,label,custom_id:ticket(k,params,more)});
    const confirm=(summary,s)=>{
      const ok=btn("Confirm",key,args,4,{confirm:true,owner:s?.user_id,actor:user.id});
      return respond("Confirm operation",summary,[row(ok,btn("Cancel","cancel",{confirmToken:ok.custom_id.slice(4)}))]);
    };
    let user;
    try {
      await i.deferReply(i.guildId?{flags:64}:{});
      for(const [t,v] of tickets)if(v.until<=now)tickets.delete(t);
      for(const [k,v] of cooldown)if(v<=now)cooldown.delete(k);
      check(!cooldown.has(did),"Please wait a moment before trying again.");
      cooldown.set(did,now+1200);
      if(i.isChatInputCommand()){
        const sub=i.options.getSubcommand(false);
        key=i.commandName+(sub?"."+sub:"");
        if(Object.hasOwn(aliases,key))key="admin."+aliases[key];
        if(require("./services").defs.some(d=>d.name===key))key="service."+key;
        args=Object.fromEntries((sub?i.options.data[0].options||[]:i.options.data).map(o=>[o.name,o.value]));
        if(i.commandName==="create-kvm")args.kind="vm";
        if(i.commandName==="create-lxc")args.kind="container";
      }else{
        const token=i.customId.slice(4), t=tickets.get(token);
        if(!i.guildId&&["home","plans","shared"].includes(token)){
          key=token==="home"?"vps.list":"vps."+token;
        }else{
        check(t && t.did===did && t.until>now,"Control expired. Run the command again.");
        if(t.k==="cancel"){
          tickets.delete(token);
          tickets.delete(t.params.confirmToken);
          return respond("Cancelled","No changes made.");
        }
        key=t.k;args={...t.params};confirmed=t.confirm;owner=t.owner;
        if(t.confirm){tickets.delete(token);check(linked(did).id===t.actor);}
        if(i.isStringSelectMenu()) args[key==="vps.buy"?"plan":"server"]=Number(i.values[0]);
        }
      }
      if(key==="vps.shared"&&!i.guildId)return respond("Shared resource history",ctx.services.shared(permit(i,"vps.list").id));
      if(["vps.plans","vps.buy"].includes(key)){
        check(!i.guildId);
        const who=permit(i,"vps.list");
        if(key==="vps.buy"){
          if(!confirmed){user=who;return confirm("Request plan #"+args.plan+(args.server?" for VPS #"+args.server:"")+"?");}
          return respond("Order",ctx.services.request(who.id,args.plan,args.server));
        }
        const plans=ctx.services.plans();
        return respond(args.server?"Request upgrade":"Available plans",plans.map(ctx.services.describe).join("\n")||"No plans published.",
          plans.length?[row({type:3,custom_id:ticket("vps.buy",args),options:plans.map(p=>({value:String(p.id),label:safe(p.name)}))})]:[]);
      }
      user=permit(i,key);
      const [group,op]=key.split(".");
      const profile=row(link("Account settings",url("/profile")));
      if(group==="service"){
        const serv=args.server?owned(user,args.server,true):null;
        const path=serv?"/servers/"+serv.id:"";
        if(op==="rebuild")return respond("Rebuild "+safe(serv.name),"Select Reinstall in the panel and confirm the data wipe.",[row(link("Review reinstall",url(path+"?tab=reinstall")))]);
        if(op==="clone"){
          const draft=review(user,op,args,serv,null,()=>{});
          return respond("Review full clone",draft.summary,[row(link("Confirm in panel",url("/admin/discord?review="+draft.token)))]);
        }
        if(["restart-vps","admin-add","admin-remove","share-user","share-ruser","restore","snapshot","migrate","schedule","lockdown","approve","decline","create-plan","backup-db","invoice","order","upgrade"].includes(op)){
          if(!confirmed)return confirm(op+" · "+Object.entries(args).map(([k,v])=>k+" "+safe(v)).join(" · ")+(op==="restore"?" · Overwrites current guest data.":""),serv);
          if(serv)check(serv.user_id===owner,"Owner changed.");
        }
        const result=await ctx.services.execute(op,args,user,linked);
        if(op==="live"||op==="graph"){
          let updates=0;
          const refresh=async()=>{
            try{
              if(settings()!==c||++updates>8)return;
              const member=await ctx.client().guilds.cache.get(c.guild).members.fetch({user:did,force:true});
              if(!member.permissions.has(8n)||linked(did).role!=="admin"||
                (c.adminRole&&did!==c.mainAdmin&&!member.roles.cache.has(c.adminRole)))return;
              const data=await ctx.services.execute(op,args,user,linked);
              if(settings()!==c)return;
              await respond("Live "+op+" · "+updates+"/8",data);
              setTimeout(refresh,15000).unref();
            }catch{}
          };
          setTimeout(refresh,15000).unref();
        }
        log(user.id,op,JSON.stringify(args));
        return respond(op,result,serv?[row(link("Open panel",url(path)))]:[]);
      }
      if(key==="help")return respond("VPS management",["Open your panel profile to link Discord.",
        ...commands(c).map(d=>d.name).map(k=>"/"+k.replace("."," "))].join("\n"),[profile]);
      if(key==="link"||key==="unlink"||key==="account")return respond("Panel account",
        key==="link"?"Sign in to the panel and connect Discord in Account Settings.":key==="unlink"?"Review your Discord connection and two-factor settings before unlinking.":safe(user.username)+" · "+user.role,[profile]);
      if(group==="admin") {
        const nodes=()=>ctx.nodes();
        if(args.kind || op.startsWith("vm-") || op==="kvm-status")check(!user.staffOnly && user.role==="admin");
        if(op==="kvm-status"){
          const rows=all("SELECT id,name,maintenance,allow_vm FROM nodes WHERE kind='normal' AND enabled=1");
          return respond("KVM readiness",rows.map(n=>{
            const a=ctx.active(n.id),v=a?.host.vm;
            const reason=n.maintenance?"Maintenance":!n.allow_vm?"Disabled":!a?"Offline":a.host.protocol<7?"Update agent":!v?.kvm?"KVM unavailable":!v.qemu?"QEMU unavailable":!v.tested?"Boot test required":"Ready";
            return safe(n.name)+" · "+reason+" · "+(a?.items.filter(x=>x.type==="qemu").length||0)+" VMs";
          }).join("\n"),[row(link("Node settings",url("/admin/nodes")))]);
        }
        if(op.startsWith("vm-")){
          const guest=owned(user,args.server,true);
          check(guest.lxd && guest.type==="qemu","Select a Normal Node KVM server.");
          const mode={"vm-reinstall":"reinstall","vm-resources":"edit","vm-migrate":"tools","vm-snapshot":"tools"}[op];
          const path=mode?"/servers/"+guest.id+"?vm="+mode:"/assets/normal-vga.html?id="+guest.id;
          return respond("KVM · "+safe(guest.name),"Sign in to your panel to open this control. Changes require confirmation there.",[row(link("Open "+op.slice(3),url(path)))]);
        }
        if(["nodes","resources"].includes(op))return respond("Infrastructure",(await nodes()).map(x=>x.line).join("\n"));
        if(op==="templates")return respond("Deployment templates",all("SELECT id,name,cores,memory,disk_size,lxd FROM vm_templates ORDER BY id DESC LIMIT 60")
          .map(t=>"#"+t.id+" "+safe(t.name)+" · "+(t.lxd?(JSON.parse(t.lxd).kind==="vm"?"KVM":"LXC"):"Proxmox")+" · "+t.cores+" CPU / "+t.memory+" MiB / "+t.disk_size+" GiB").join("\n"),[row(link("Templates",url("/admin/templates")))]);
        if(op==="logs")return respond("Recent actions",all("SELECT id,user_id,action,created_at FROM audit_logs ORDER BY id DESC LIMIT 25")
          .map(x=>x.created_at+" · "+safe(x.action)+" · actor "+(x.user_id||"system")).join("\n"),[row(link("Audit logs",url("/admin/logs")))]);
        if(["list","search","user"].includes(op)){
          const target=op==="user"?linked(args.customer):null;
          const list=all("SELECT id,name,user_id,is_suspended,expires_at FROM servers WHERE (?=0 OR user_id=?) AND (instr(lower(name),lower(?)) OR CAST(id AS TEXT)=?) ORDER BY id DESC LIMIT 60",target?.id||0,target?.id||0,args.query||"",args.query||"");
          return respond(target?"VPSs for "+target.username:"Panel VPSs",list.map(s=>"#"+s.id+" "+safe(s.name)+" · owner "+s.user_id+" · "+(s.is_suspended?"suspended":expiry(s))).join("\n"));
        }
        if(op==="maintenance"){
          const n=get("SELECT id,name FROM nodes WHERE kind='normal' AND id=?",args.node);
          check(n,"Unknown Normal Node.");
          if(!confirmed)return confirm((args.enabled?"Pause":"Resume")+" new deployments on "+safe(n.name)+"?");
          run("UPDATE nodes SET maintenance=? WHERE id=?",Number(args.enabled),n.id);
          log(user.id,"maintenance",n.id+" "+args.enabled);

          return respond("Maintenance updated",safe(n.name)+(args.enabled?" · paused":" · open"));
        }
        const s=op==="create"?null:owned(user,args.server,true);
        if(["create","transfer","resize","delete"].includes(op)){
          const target=args.customer?linked(args.customer):null;
          if(args.plan){
            const plan=get("SELECT * FROM bot_plans WHERE id=? AND guild=?",args.plan,c.guild);
            check(plan,"Plan unavailable.");
            args.cores=plan.cores;args.memory=plan.memory;args.disk=plan.disk;
            if(op==="create")args.days=plan.days;
          }
          if(op==="create"){
            check(!!args.template!==!!args.image,"Select either a template or an LXD image.");
            if(args.image)check(ctx.images(args.node,args).includes(args.image),"Select an image on an online available node.");
          }
          const draft=review(user,op,args,s,target,msg=>respond("Deployment",msg));
          return respond("Review "+op,draft.summary+"\nSign in and confirm within five minutes.",[row(link("Review in panel",url("/admin/discord?review="+draft.token)))]);
        }
        check(["suspend","unsuspend","renew"].includes(op));
        if(!confirmed)return confirm(op+" #"+s.id+" "+safe(s.name)+(args.days?" for "+args.days+" days":"")+"?",s);
        check(s.user_id===owner,"Owner changed. Start again.");
        await action(user,op,s,{days:args.days,reason:args.reason||"Discord administration",auto_unsuspend:false});
        log(user.id,op,String(s.id));
        return respond("Operation complete",op+" · #"+s.id);
      }
      const servers=all("SELECT id,name FROM servers WHERE user_id=? ORDER BY id",user.id);
      if(!servers.length)return respond("Your VPSs","No VPSs assigned.",[profile]);
      if(op==="list"||!args.server&&servers.length>1){
        check(!c.disabled.includes("vps.dashboard"),"Dashboard is disabled.");
        const page=Math.min(args.page||0,Math.floor((servers.length-1)/25));
        const slice=servers.slice(page*25,page*25+25);
        const nav=[];
        if(page)nav.push(btn("Previous","vps.list",{page:page-1}));
        if((page+1)*25<servers.length)nav.push(btn("Next","vps.list",{page:page+1}));
        return respond("Your VPSs","Select a server to open its dashboard.",[
          row({type:3,custom_id:ticket("vps.dashboard"),options:slice.map(x=>({label:("#"+x.id+" "+safe(x.name)).slice(0,100),value:String(x.id)}))}),
          ...(nav.length?[row(...nav)]:[])]);
      }
      const s=owned(user,args.server||servers[0].id);
      const ref={server:s.id},path="/servers/"+s.id;
      const panel=link("Open panel",url(path)), title="#"+s.id+" "+safe(s.name);
      if(op==="renew"){
        const known=get("SELECT id FROM discord_renewals WHERE server=? AND owner=? AND state='open'",s.id,user.id);
        if(!known){
          run("INSERT INTO discord_renewals(server,owner,state) VALUES(?,?,'open')",s.id,user.id);
          log(user.id,"request",String(s.id));
          await channel("renewals","Renewal requested for "+title+" · "+url("/admin/discord")).catch(()=>{});
        }
        return respond(title,known?"A request is already open.":"Renewal requested. Your expiry is unchanged until approval.");
      }
      if(op==="expiry")return respond(title,"Expires "+expiry(s)+" · auto-renew "+(s.auto_renew?"on":"off"),[row(panel)]);
      if(s.is_suspended||Date.parse(s.expires_at)<=now)return respond(title,"Suspended or expired. Contact your provider.",[row(panel)]);
      if(["start","stop","restart"].includes(op)){
        check(s.enabled,"Node disabled.");
        if(!confirmed)return confirm(op+" "+title+"?"+(op==="stop"?" This forces a stop.":""),s);
        check(s.user_id===owner);
        await action(user,"action",s,{action:op==="restart"?"reboot":op});
        log(user.id,op,String(s.id));
        return respond(title,"Power action submitted. Refresh for current status.",[row(btn("Refresh","vps.dashboard",ref))]);
      }
      if(["console","reinstall"].includes(op))return respond(title,op==="console"?"Sign in and select Console.":"Review the OS and confirm the data wipe in the panel.",[row(link("Open "+op,url(path+(op==="reinstall"?"?tab=reinstall":""))))]);
      if(["network","ports"].includes(op)){
        const spec=JSON.parse(s.lxd||"{}");
        const ip=get("SELECT ip_address FROM template_ips WHERE server_id=? AND status='used'",s.id);
        return respond(title,[ip?.ip_address||"See the panel for network addresses.",...(spec.ports||[]).map(p=>p.proto+" IPv"+(p.ipv6?6:4)+" "+p.host+" → "+p.guest)].join("\n"),[row(panel)]);
      }
      if(op==="stats"&&ctx.services)return respond(title,ctx.services.history(s),[row(panel)]);
      const m=await metrics(s).catch(()=>({}));
      check(permit(i,key).id===user.id);owned(user,s.id);
      const controls=ops=>ops.filter(k=>!c.disabled.includes("vps."+k)).map(k=>btn(k==="dashboard"?"Refresh":k,"vps."+k,ref,k==="stop"?4:k==="start"?3:2));
      const buttons=[controls(["start","stop","restart"]),controls(["dashboard","stats","network","renew","list"]),controls(["console","reinstall","ports","expiry"]),[panel,link("Settings",url(path+"?tab=edit")),...(!i.guildId?[btn("Upgrade","vps.plans",ref)]:[])]];
      return respond(title,[safe(m.status||"Status unavailable")+" · "+safe(s.os_label||s.os_type||s.type)+" · "+safe(s.location||s.node_name),
        "CPU "+pct(m.cpu)+" · "+(m.cpus||"—")+" cores","RAM "+gb(m.mem)+" / "+gb(m.maxmem),"Disk "+gb(m.disk)+" / "+gb(m.maxdisk),
        "Uptime "+(Number.isFinite(m.uptime)?Math.floor(m.uptime/60)+" minutes":"—"),
        "Expires "+expiry(s)+" · auto-renew "+(s.auto_renew?"on":"off")].join("\n"),buttons.filter(b=>b.length).map(b=>row(...b)));
    }catch(err){
      log(user?.id,"denied",safe(key)+" · "+did);
      if(i.deferred)await respond("Could not complete request",err instanceof PublicError?err.message:"Check the panel for status before retrying.",[row(link("Account settings",url("/profile")))]);
    }
  }
  return {handle,reset,linked};
}
module.exports={commands,controls,names,admin,check,PublicError,safe,uid,pct,gb};
