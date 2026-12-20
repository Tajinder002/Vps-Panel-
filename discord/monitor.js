"use strict";
const {safe,pct}=require("./commands");
function monitor({all,get,run,settings,client,send,dm,nodes,problem}) {
  let scanning=false;
  const state=(k)=>get("SELECT value FROM discord_state WHERE name=?",k)?.value;
  const save=(k,v)=>run("INSERT OR REPLACE INTO discord_state VALUES(?,?)",k,String(v));
  async function roles(guild,c,people,servers) {
    const managed=["customerRole","premiumRole","resellerRole"].filter(k=>c[k]);
    if(!managed.length)return;
    const ids=new Set(people.map(x=>x.discord_id));
    const tracked=all("SELECT name FROM discord_state WHERE name LIKE ?",c.guild+"/member/%");
    for(const x of tracked)ids.add(x.name.split("/").pop());
    for(const did of ids){
      if(settings()!==c)return;
      const key=c.guild+"/member/"+did;
      const matches=people.filter(x=>x.discord_id===did);
      const u=matches.length===1&&matches[0].active?matches[0]:null;
      const active=u && servers.some(s=>s.user_id===u.id&&!s.is_suspended&&(!s.expires_at||Date.parse(s.expires_at)>Date.now()));
      const wanted={customerRole:!!active,premiumRole:!!active&&c.premium.includes(u.id),resellerRole:!!u&&c.resellers.includes(u.id)};
      const stamp=JSON.stringify(managed.map(k=>[c[k],wanted[k]]));
      const old=JSON.parse(state(key)||"{}");
      if(old.stamp===stamp && Date.now()-old.time<3600000)continue;
      try {
        const m=await guild.members.fetch({user:did,force:true});
        for(const field of managed){
          const role=guild.roles.cache.get(c[field]);
          if(!role?.editable||role.managed||role.permissions.bitfield!==0n)throw Error("Use an editable role without server permissions.");
          if(settings()!==c)return;
          if(wanted[field]!==m.roles.cache.has(role.id))
            await m.roles[wanted[field]?"add":"remove"](role.id,"Hosting membership sync");
        }
        if(u)save(key,JSON.stringify({stamp,time:Date.now()}));
        else run("DELETE FROM discord_state WHERE name=?",key);
      }catch(e){if(e.code!==10007)problem("Role sync failed. Check role permissions and hierarchy.");}
    }
  }
  async function scan(){
    const c=settings(),bot=client();
    if(scanning||!c.enabled||!bot?.isReady())return;
    const guild=bot.guilds.cache.get(c.guild);
    if(!guild)return;
    scanning=true;
    const prefix=c.guild+"/";
    const valid=()=>settings()===c && client()===bot;
    const post=async(k,msg)=>{if(valid()&&c[k])await send(k,msg).catch(()=>problem("Check the "+k+" channel."));};
    try {
      const people=all("SELECT id,discord_id,active FROM users WHERE discord_id IS NOT NULL AND discord_id!=''");
      const servers=all("SELECT id,user_id,name,is_suspended,expires_at,os_type,os_label,lxd,type,vmid FROM servers");
      const snapshot=prefix+"inventory";
      const previous=JSON.parse(state(snapshot)||"null");
      const next={};
      for(const s of servers){
        if(!valid())return;
        const label="#"+s.id+" "+safe(s.name);
        const p=previous?.[s.id];
        const spec=JSON.parse(s.lxd||"{}");
        const resources=[spec.cores,spec.memory,spec.disk].join("/");
        next[s.id]={owner:s.user_id,until:s.expires_at,locked:s.is_suspended,resources};
        const message=async text=>{
          if(c.dms&&valid()) await dm(s.user_id,text,s.id).catch(()=>problem("A customer DM could not be delivered."));
        };
        if(previous&&(!p||p.owner!==s.user_id)){
          const details=spec.cores?" · "+spec.cores+" CPU · "+spec.memory+" MiB · "+spec.disk+" GiB":"";
          await message("VPS assigned · "+label+" · "+safe(s.os_label||s.os_type||s.type)+details+" · "+(s.expires_at||"Lifetime"));
          await post("logs","Assigned "+label+" to account "+s.user_id);
        } else if(p){
          if(p.locked!==s.is_suspended){
            const msg=label+(s.is_suspended?" suspended":" unsuspended");
            await message(msg);await post("expiry",msg);
          }
          if(p.until!==s.expires_at){
            const msg=label+" · expiry updated · "+(s.expires_at||"Lifetime");
            await message(msg);await post("expiry",msg);
            run("UPDATE discord_renewals SET state='renewed' WHERE server=? AND owner=? AND state='open'",s.id,s.user_id);
          }
          if(resources!==p.resources)await post("logs",label+" resource limits changed");
        }
        const hours=(Date.parse(s.expires_at)-Date.now())/3600000;
        if(c.dms&&!s.is_suspended&&hours>0){
          const due=c.hours.filter(h=>hours<=h).sort((a,b)=>a-b)[0];
          const marker=prefix+"due/"+s.id;
          const value=JSON.stringify([s.user_id,s.expires_at,due]);
          if(due&&state(marker)!==value){
            await message(label+" expires <t:"+Math.floor(Date.parse(s.expires_at)/1000)+":R>. Open Manage VPS and select Renew to request an extension.");
            save(marker,value);
          }
        }
      }
      for(const id of Object.keys(previous||{}))if(!next[id]){
        await post("logs","VPS #"+id+" removed");
        run("DELETE FROM discord_state WHERE name=?",prefix+"due/"+id);
      }
      if(!valid())return;
      save(snapshot,JSON.stringify(next));
      for(const n of all("SELECT id,name,maintenance FROM nodes WHERE kind='normal'")){
        const key=prefix+"maintenance/"+n.id;
        if(state(key)!=null && +state(key)!==n.maintenance)
          await post("maintenance",safe(n.name)+(n.maintenance?" entered maintenance":" resumed deployments"));
        save(key,n.maintenance);
      }
      if(c.alerts||c.status||c.nodeLog){
        const stats=await nodes();
        if(!valid())return;
        for(const x of stats){
          const key=prefix+"node/"+x.id, flag=x.online?"online":"offline";
          if(state(key)!==flag&&(!x.online||state(key)))await post("nodeLog",safe(x.name)+" · "+flag);
          save(key,flag);
          for(const metric of ["cpu","ram","disk"]){
            const high=x[metric]*100>=c[metric], marker=key+"/"+metric;
            if(high&&state(marker)!=="1")await post("alerts",safe(x.name)+" · "+metric.toUpperCase()+" "+pct(x[metric]));
            if(x.online)save(marker,high?1:0);
          }
        }
        if(c.status){
          const key=prefix+"status/"+c.status;
          const body=("**"+safe(c.brand)+" · Node status**\n"+stats.map(x=>x.line).join("\n")).slice(0,1850)+"\nUpdated <t:"+Math.floor(Date.now()/1000)+":R>";
          const id=state(key);
          let msg;
          try { msg=await send("status",body,id); }
          catch(e){if(e.code!==10008)throw e;msg=await send("status",body);}
          if(msg)save(key,msg.id);
        }
      }
      await roles(guild,c,people,servers);
    }finally{scanning=false;}
  }
  return scan;
}
module.exports=monitor;
