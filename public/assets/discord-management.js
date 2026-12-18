"use strict";
(()=>{
  const $=id=>document.getElementById(id), form=$("config");
  const csrf=document.querySelector('meta[name="csrf"]').content;
  const endpoint="/admin/discord-management";
  async function api(path,body,method=body?"POST":"GET"){
    const r=await fetch("/api"+path,{method,headers:{"Content-Type":"application/json","x-csrf-token":csrf},body:body?JSON.stringify(body):undefined});
    const x=await r.json();
    if(!r.ok||x.error)throw Error(x.error||"Request failed.");
    return x;
  }
  const post=(op,data={})=>api(endpoint,{op,...data});
  const lists=["hours","premium","resellers"],numbers=["cpu","ram","disk"];
  const groups={
    general:{guild:"Discord server ID",url:"Panel URL",brand:"Embed footer",color:"Embed color (#5865F2)"},
    roles:{adminRole:"Admin role ID",staffRole:"Staff role ID",customerRole:"Customer role ID",premiumRole:"Premium role ID",premium:"Premium panel user IDs, comma-separated",resellerRole:"Reseller role ID",resellers:"Reseller panel user IDs, comma-separated"},
    channels:{logs:"VPS logs",nodeLog:"Node availability",alerts:"Resource alerts",expiry:"Expiry and renewal logs",security:"Denied actions",renewals:"Renewal requests",maintenance:"Maintenance",status:"Live status board"},
    monitor:{hours:"Reminder hours, comma-separated",cpu:"CPU alert (%)",ram:"RAM alert (%)",disk:"Disk alert (%)"}
  };
  function field(parent,key,title,value,checked){
    const label=document.createElement("label"),input=document.createElement("input");
    input.name=key;input.value=value;
    if(checked!==undefined){input.type="checkbox";input.checked=checked;label.append(input,title);}
    else{
      if(numbers.includes(key)){input.type="number";input.min=1;input.max=100;input.required=true;}
      label.append(title,input);
    }
    $(parent).append(label);
  }
  async function perform(button,fn){
    button.disabled=true;
    try{await fn();}catch(e){$("message").textContent=e.message;$("health").textContent=e.message;}
    finally{button.disabled=false;}
  }
  function render(x,initial=false){
    $("state").textContent=x.connected?"Online":x.config.enabled?"Connecting or offline":"Disabled";
    $("health").textContent=x.error||(x.configured?"Bot token detected.":"Bot token missing. Save it in .env and restart the panel.");
    if(initial){
      form.hidden=false;
      for(const key of ["enabled","dms"])form.elements[key].checked=x.config[key];
      for(const [group,fields] of Object.entries(groups))for(const [key,title] of Object.entries(fields))
        field(group,key,title,x.config[key]);
      for(const k of x.available)field("commands","command","/"+k.replace("."," "),k,!x.config.disabled.includes(k));
      for(const k of x.delegated)field("staff","staff",k,k,x.config.staff.includes(k));
    }
    $("queue").replaceChildren();
    if(!x.requests.length)$("queue").textContent="No pending requests.";
    for(const r of x.requests){
      const line=document.createElement("p"),days=document.createElement("input");
      line.className="row";
      days.type="number";days.min=1;days.max=36500;days.value=30;days.style.width="95px";
      line.append("#"+r.server+" "+r.name+" · "+r.username+" · days",days);
      for(const op of ["approve","decline"]){
        const b=document.createElement("button");b.textContent=op;
        b.onclick=()=>perform(b,async()=>{
          if(confirm(op+" renewal for VPS #"+r.server+"?"))render(await post(op,{id:r.id,days:Number(days.value)}));
        });
        line.append(b);
      }
      $("queue").append(line);
    }
  }
  form.onsubmit=e=>{
    e.preventDefault();
    perform($("save"),async()=>{
      const data=new FormData(form),config={};
      for(const fields of Object.values(groups))for(const key of Object.keys(fields)){
        const value=data.get(key).trim();
        config[key]=numbers.includes(key)?Number(value):lists.includes(key)?value.split(/[,\s]+/).filter(Boolean).map(Number):value;
      }
      for(const key of ["enabled","dms"])config[key]=data.has(key);
      config.staff=data.getAll("staff");
      config.disabled=[...form.querySelectorAll('[name="command"]:not(:checked)')].map(el=>el.value);
      render(await post("save",{config}));
      $("message").textContent="Saved. Refresh status after the bot connects.";
    });
  };
  for(const op of ["sync","test","check"])$(op).onclick=()=>perform($(op),async()=>{
    render(await (op==="check"?api(endpoint):post(op)));
    $("message").textContent=op==="test"?"Test sent.":op==="sync"?"Commands synchronized.":"Status refreshed.";
  });
  async function init(){
    render(await api(endpoint),true);
    const token=new URLSearchParams(location.search).get("review");
    if(!token)return;
    $("review").hidden=false;
    $("approve").disabled=true;
    const meta=await post("review",{token});
    $("summary").textContent=meta.summary;
    $("passwordBox").hidden=meta.op!=="create";
    $("password").required=meta.op==="create";
    $("approve").textContent=meta.op==="delete"?"Permanently delete VPS":"Confirm "+meta.op;
    if(meta.op==="delete")$("approve").className="danger";
    $("approve").disabled=false;
    $("approval").onsubmit=async e=>{
      e.preventDefault();
      if($("approve").disabled||!confirm(meta.summary+"\nContinue?"))return;
      $("approve").disabled=true;
      try{
        const task=await post("accept",{token});
        if(task.op==="create")task.body.password=$("password").value;
        $("password").value="";
        $("progress").textContent="Submitting to the panel…";
        let result=await api(task.route,task.body,task.method);
        if(result.job){
          const path="/normal/jobs/"+result.job;
          do {
            await new Promise(r=>setTimeout(r,2000));
            result=await api(path);
            if(result.pending)$("progress").textContent=(result.stage||"Agent working")+" · "+Math.max(0,Math.floor((Date.now()-result.started)/1000))+"s";
          }while(result.pending);
        }
        $("progress").textContent="Completed"+(result.id?" · VPS #"+result.id:"")+".";
      }catch(err){$("progress").textContent=err.message+" Check the panel before retrying.";}
    };
  }
  init().catch(e=>{$("health").textContent=e.message;$("summary").textContent=e.message;});
})();
