"use strict";
(()=>{
  const $=id=>document.getElementById(id), form=$("config");
  const csrf=document.querySelector('meta[name="csrf"]').content;
  const endpoint="/admin/discord-management";
  async function api(path,body,method=body?"POST":"GET"){
    const r=await fetch("/api"+path,{method,headers:{"Content-Type":"application/json","x-csrf-token":csrf},body:body?JSON.stringify(body):undefined});
    const x=await r.json();
    if(!r.ok||(x.error&&!x.config))throw Error(x.error||"Request failed.");
    return x;
  }
  const post=(op,data={})=>api(endpoint,{op,...data});
  const lists=["hours","premium","resellers"],numbers=["cpu","ram","disk"];
  const groups={
    general:{mainAdmin:"Main admin Discord ID",guild:"Discord server ID",url:"Panel URL",brand:"Embed footer",color:"Embed color (#5865F2)"},
    roles:{adminRole:"Admin role ID",staffRole:"Staff role ID",customerRole:"Customer role ID",premiumRole:"Premium role ID",premium:"Premium panel user IDs, comma-separated",resellerRole:"Reseller role ID",resellers:"Reseller panel user IDs, comma-separated"},
    channels:{logs:"VPS logs",nodeLog:"Node availability",alerts:"Resource alerts",expiry:"Expiry and renewal logs",security:"Denied actions",renewals:"Renewal requests",maintenance:"Maintenance",status:"Live status board"},
    monitor:{hours:"Reminder hours, comma-separated",cpu:"CPU alert (%)",ram:"RAM alert (%)",disk:"Disk alert (%)"}
  };
  function field(parent,key,title,value,checked){
    const label=document.createElement("label"),input=document.createElement("input");
    input.name=key;input.value=value;
    if(key==="guild")input.readOnly=true;
    if(key==="color")input.type="color";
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
    current=x;
    $("state").dataset.online=String(x.connected);
    $("health").textContent=x.error||"";
    $("count").textContent="("+x.requests.length+")";
    if(initial){
      $("inspect").disabled=false;
      if(x.configured)$("botKey").placeholder="Token saved · leave blank to reuse";
      $("panelUrl").value=x.config.url||(location.protocol==="https:"?location.origin:"");
      form.hidden=false;
      for(const key of ["enabled","dms","backups"])form.elements[key].checked=x.config[key];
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
  const secret=$("botKey"),list=$("guildList"),feedback=$("feedback");
  let current, botName="",busy=false,invited=false,poll;
  function step(n){
    feedback.textContent="";
    ["first","second","third"].forEach((id,i)=>$(id).hidden=i!==n);
    document.querySelectorAll("nav span").forEach((el,i)=>el.className=i<n?"done":i===n?"active":"");
    $("wizard").hidden=false;
    $("manage").hidden=$("connected").hidden=true;
  }
  function home(){
    secret.value="";
    secret.type="password";$("showKey").textContent="Show";
    $("wizard").hidden=true;
    $("manage").hidden=$("connected").hidden=false;
    $("headline").textContent=current.connected?"Bot connected":current.config.enabled?"Connection status":"Bot paused";
    $("where").textContent=(botName?botName+" · ":"")+"Server "+(list.selectedOptions[0]?.textContent||current.config.guild);
  }
  async function loadChoices(guild){
    const fields=form.elements;
    try{
      const data=await post("options",{guild,botToken:""});
      if(current.config.guild!==guild)return;
      for(const group of ["channels","roles"])for(const key of Object.keys(groups[group])){
        const channel=group==="channels";
        if(!channel&&!key.endsWith("Role"))continue;
        const old=fields[key],select=document.createElement("select");
        select.name=key;
        select.add(new Option(channel?"Off":"No role selected",""));
        for(const item of channel?data.channels:data.roles)
          select.add(new Option((channel?"#":"@")+item.name,item.id));
        if(old.value&&![...select.options].some(o=>o.value===old.value))
          select.add(new Option("Saved ID "+old.value,old.value));
        select.value=old.value;
        old.replaceWith(select);
      }
    }catch{$("message").textContent="Could not load role and channel names. Your saved settings are unchanged.";}
  }
  function watch(){
    clearInterval(poll);
    let left=12;
    poll=setInterval(async()=>{
      try{
        const x=await api(endpoint);
        if(!$("wizard").hidden)return clearInterval(poll);
        render(x);home();
        if(x.connected||x.error||!--left)clearInterval(poll);
      }catch(e){clearInterval(poll);$("health").textContent=e.message;}
    },2500);
  }
  $("showKey").onclick=()=>{
    secret.type=secret.type==="password"?"text":"password";
    $("showKey").textContent=secret.type==="password"?"Show":"Hide";
  };
  $("change").onclick=()=>{clearInterval(poll);$("cancel").hidden=false;step(0);};
  $("cancel").onclick=()=>{botName="";list.replaceChildren();home();};
  $("back").onclick=()=>{invited=false;step(0);};
  $("prev").onclick=()=>step(1);
  $("invite").onclick=()=>{invited=true;};
  window.addEventListener("focus",()=>{
    if(invited&&!$("second").hidden&&!busy){invited=false;inspect();}
  });
  list.onchange=()=>{$("next").disabled=!list.value;};
  $("next").onclick=()=>{
    if(!list.value)return;
    $("summaryBot").textContent=botName+" → "+list.selectedOptions[0].textContent;
    $("address").open=!$("panelUrl").value;
    step(2);
  };
  async function processRequest(text,fn){
    if(busy)return;
    busy=true;
    const controls=[...$("wizard").querySelectorAll("button,input,select")];
    controls.forEach(x=>x.disabled=true);
    feedback.textContent=text;
    secret.type="password";$("showKey").textContent="Show";
    try{await fn();}catch(e){feedback.textContent=e.message;}
    finally{busy=false;controls.forEach(x=>x.disabled=false);list.onchange();}
  }
  function inspect(){
    if(!secret.value.trim()&&!current.configured){feedback.textContent="Paste the token from the Bot tab first.";secret.focus();return;}
    return processRequest("Checking your bot and servers…",async()=>{
      const data=await post("inspect",{botToken:secret.value.trim()});
      botName=data.name;
      $("botName").textContent="Verified · "+data.name;
      $("invite").href="https://discord.com/oauth2/authorize?client_id="+data.id+"&scope=bot%20applications.commands&permissions=0";
      const selected=list.value||current.config.guild;
      list.replaceChildren(new Option("Select a server",""));
      for(const g of data.guilds)list.add(new Option(g.name,g.id));
      const empty=!data.guilds.length;
      $("invite").className=empty?"primary":"";
      $("empty").hidden=!empty;
      $("selector").hidden=$("next").hidden=empty;
      $("pickTitle").textContent=empty?"Invite your bot":"Choose a server";
      list.value=data.guilds.some(g=>g.id===selected)?selected:data.guilds.length===1?data.guilds[0].id:"";
      step(1);
    });
  }
  $("inspect").onclick=$("refreshGuilds").onclick=inspect;
  secret.onkeydown=e=>{if(e.key==="Enter")inspect();};
  $("connect").onclick=()=>processRequest("Connecting to Discord…",async()=>{
    const url=$("panelUrl").value.trim();
    if(!url.startsWith("https://")){
      $("address").open=true;
      throw Error("Enter your public HTTPS panel address.");
    }
    const x=await post("connect",{botToken:secret.value.trim(),guild:list.value,url});
    render(x);
    form.elements.guild.value=x.config.guild;
    form.elements.url.value=x.config.url;
    form.elements.enabled.checked=true;
    secret.placeholder="Leave blank to use the saved token";
    home();watch();loadChoices(x.config.guild);
  });
  form.onsubmit=e=>{
    e.preventDefault();
    perform($("save"),async()=>{
      const invalid=form.querySelector(":invalid");
      if(invalid){invalid.closest("details").open=true;invalid.reportValidity();return;}
      const data=new FormData(form),config={};
      for(const fields of Object.values(groups))for(const key of Object.keys(fields)){
        const value=data.get(key).trim();
        config[key]=numbers.includes(key)?Number(value):lists.includes(key)?value.split(/[,\s]+/).filter(Boolean).map(Number):value;
      }
      for(const key of ["enabled","dms","backups"])config[key]=data.has(key);
      config.staff=data.getAll("staff");
      config.disabled=[...form.querySelectorAll('[name="command"]:not(:checked)')].map(el=>el.value);
      render(await post("save",{config}));home();if(config.enabled)watch();
      $("message").textContent="Saved. Refresh status after the bot connects.";
    });
  };
  for(const op of ["sync","test","check"])$(op).onclick=()=>perform($(op),async()=>{
    render(await (op==="check"?api(endpoint):post(op)));
    home();
    $("message").textContent=op==="test"?"Test sent.":op==="sync"?"Commands synchronized.":"Status refreshed.";
  });
  async function init(){
    const initial=await api(endpoint);
    render(initial,true);
    if(initial.configured&&initial.config.guild){
      home();loadChoices(initial.config.guild);
      if(initial.config.enabled&&!initial.connected)watch();
    }else step(0);
    const token=new URLSearchParams(location.search).get("review");
    if(!token)return;
    $("wizard").hidden=$("connected").hidden=$("manage").hidden=true;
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

