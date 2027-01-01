"use strict";
const {uid,check,safe}=require("./commands");
module.exports=function({get,settings,linked,progress}){
  const drafts=new Map(),approved=new Map(),live=new Map();
  progress.on("begin",(token,actor,key)=>{
    const d=approved.get(token);
    if(d && d.actor===actor && Date.now()<d.until){
      approved.delete(token);
      live.set(key,d);
      update(key,"Capacity verified. Waiting for the node.");
    }
  });
  function update(key,msg){
    const d=live.get(key);
    if(!d||Date.now()>=d.until)return;
    d.chain=d.chain.then(()=>{
      if(settings().enabled && linked(d.did).id===d.actor)return d.report(msg);
    }).catch(()=>{});
  }
  progress.on("stage",update);
  progress.on("end",(key,id)=>{
    update(key,id?"VPS #"+id+" created.":"Creation failed. Check the panel for details.");
    live.delete(key);
  });
  setInterval(()=>{
    for(const map of [drafts,approved,live])for(const [k,d] of map)if(d.until<Date.now())map.delete(k);
  },60000).unref();
  function plan(op,a,s,target){
    let route="/servers/"+s?.id,method="POST",body={},summary="";
    if(op==="create"){
      const t=a.image?{id:0,name:"Custom LXD",node_id:a.node||0,
        lxd:JSON.stringify({image:a.image,kind:a.kind}),cores:1,memory:1024,disk_size:a.kind==="vm"?20:5}:
        get("SELECT * FROM vm_templates WHERE id=?",a.template);
      check(t,"Template not found. See /admin templates.");
      check(/^[A-Za-z][A-Za-z0-9-]{0,61}[A-Za-z0-9]$/.test(a.name),"Use a valid 2–63 character hostname.");
      const spec=JSON.parse(t.lxd||"{}");
      if(a.kind)check(t.lxd && (spec.kind==="vm")===(a.kind==="vm"),"Choose a matching Normal Node template.");
      const days=a.days??t.default_duration_days??0;
      const cores=a.cores??t.cores,memory=a.memory??t.memory,disk=a.disk??t.disk_size;
      body={name:a.name,userId:target.id,cores,memory,disk};
      if(t.lxd){
        route="/admin/servers/normal";
        check(!a.auto_renew||days>0,"Set a renewal duration.");
        body={...spec,...body,...(t.id?{poolTemplateId:t.id}:{}),swap:a.swap??spec.swap??0,startup:spec.startup||"restore",rate:a.rate??spec.rate??0,
          nodeId:a.node??(a.template?t.node_id:0)??0,image:spec.image,days,autoRenew:!!a.auto_renew};
      } else {
        check(!a.node&&!a.rate&&!a.auto_renew,"Proxmox uses the template's network and node.");
        route="/admin/templates/"+t.id+"/deploy";
        body.duration_days=days;
        body.disk_size=disk;
      }
      summary="Create "+a.name+" for "+safe(target.username)+" (#"+target.id+") · "+safe(t.name)+
        " · "+(t.lxd?spec.image:"Proxmox")+" · node "+((body.nodeId??t.node_id)||"automatic")+" · "+cores+" CPU, "+memory+" MiB, "+disk+" GiB · "+(days?days+" days":"Lifetime")+
        (body.rate?" · "+body.rate+" Mbit/s":"")+(body.autoRenew?" · auto-renew":"");
    }else{
      summary=op+" #"+s.id+" "+safe(s.name)+" · current owner "+s.user_id+" · VMID "+s.vmid;
      if(op==="clone"){
        check(!s.lxd,"Full clones require Proxmox.");
        route+="/clone";body={name:a.name,newVmid:a.vmid,userId:s.user_id,full:true};
        summary+=" · Full clone "+safe(a.name)+" VMID "+a.vmid+" with the same owner.";
      }else if(op==="delete"){
        method="DELETE";body.confirm_vmid=s.vmid;
        summary+=" · Permanently destroy this server and its disks.";
      }else if(op==="transfer"){
        route+=s.lxd?"/owner":"/edit";body.userId=target.id;
        summary+=" · Give "+safe(target.username)+" (#"+target.id+") access to all data.";
      }else{
        check(op==="resize"&&(a.cores||a.memory||a.disk),"Specify cores, memory or disk.");
        route+="/edit";
        const spec=JSON.parse(s.lxd||"{}");
        if(s.lxd)body={cores:spec.cores,memory:spec.memory,disk:spec.disk,swap:spec.swap,rate:spec.rate};
        if(a.cores)body.cores=a.cores;
        if(a.memory)body.memory=a.memory;
        if(a.disk)body[s.lxd?"disk":"newTotalDiskGb"]=a.disk;
        summary+=" · "+(a.cores||"unchanged")+" CPU, "+(a.memory||"unchanged")+" MiB, "+(a.disk||"unchanged")+" GiB. May restart the server.";
      }
    }
    return {route,method,body,summary,op};
  }
  function create(actor,op,args,s,target,report){
    for(const [key,d] of drafts)if(d.until<Date.now())drafts.delete(key);
    const token=uid(), task=plan(op,args,s,target);
    drafts.set(token,{report,actor:actor.id,did:actor.discord_id,until:Date.now()+300000,args,task});
    return {token,summary:task.summary};
  }
  function resolve(token,user,consume){
    const d=drafts.get(token);
    check(d&&d.until>Date.now()&&d.actor===user.id&&user.role==="admin"&&user.discord_id===d.did&&settings().enabled,"Review expired or unavailable.");
    check(linked(d.did).id===user.id);
    const {args,task}=d;
    const s=args.server?get("SELECT * FROM servers WHERE id=?",args.server):null;
    check(!args.server||s,"VPS no longer exists.");
    const fresh=plan(task.op,args,s,args.customer?linked(args.customer):null);
    check(JSON.stringify(fresh)===JSON.stringify(task),"Details changed. Start again in Discord.");
    if(consume){
      drafts.delete(token);
      if(task.route==="/admin/servers/normal"){
        fresh.body.discordReview=token;
        approved.set(token,{...d,chain:Promise.resolve(),until:Date.now()+540000});
      }
    }
    return consume?fresh:{op:task.op,summary:task.summary};
  }
  return {create,resolve,reset:()=>{drafts.clear();approved.clear();live.clear();}};
};
