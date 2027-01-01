// Normal Node virtual machines. Controls use the same session and CSRF token as the panel.
const Kvm = (() => {
  const post=(path,body)=>api(path,{method:"POST",body:JSON.stringify(body)});
  const option=(v,label,sel)=>`<option value="${esc(String(v))}" ${sel?"selected":""}>${esc(String(label))}</option>`;
  const badge=(label,ok)=>`<span class="vm-check ${ok?"ok":""}">${esc(label)}</span>`;
  const toggle=(k,label,v)=>`<label><input name="${k}" type="checkbox" ${v?"checked":""}> ${label}</label>`;
  const text=(k,label,v="",attrs="")=>`<div class="field"><label>${label}</label><input name="${k}" value="${esc(String(v))}" ${attrs}></div>`;
  const rates=d=>["read","write"].map(k=>text(k+"Rate","Disk "+k+" · MB/s",d[k+"Rate"]||0,'type="number" min="0" max="100000"')).join("");
  const io=d=>`<div class="vm-block"><h3>Disk bandwidth</h3><div class="vm-fields">${rates(d)}</div><p>0 leaves the rate unlimited.</p></div>`;
  function advanced(d,template) {
    return `<div class="vm-block" id="vmOptions">
      <input type="hidden" name="kind" value="vm">
      <div class="vm-head"><h3>Virtual hardware</h3><span class="vm-badge">KVM · UEFI</span></div>
      <div class="vm-group">${toggle("secureBoot","Secure Boot",d.secureBoot)} ${toggle("tpm","Virtual TPM 2.0",d.tpm)}
        <span data-linux>${toggle("cloudInit","Cloud-init hostname",d.cloudInit)}</span></div>
      <div data-install hidden><div class="field"><label>Optional VirtIO driver CD</label><select name="drivers"></select></div>
        <p>The ISO boots first. Finish installation in Display and eject it before booting from disk. For Windows use licensed installation media and load storage and network drivers from the second CD.</p>
        <div class="vm-group"><button type="button" class="btn ghost small" id="winPreset">Windows 11 preset</button><span class="small muted">2 vCPU · 4 GiB · 64 GiB · Secure Boot · TPM</span></div>
      </div>
      <details><summary>Network, storage and cloud-init</summary>
        <div class="vm-fields"><div class="field"><label>LXD network</label><select name="network"></select></div>
          ${template?"":text("ipv4","Reserved IPv4 · optional",d.ipv4)}
          ${template?"":text("ipv6","Reserved IPv6 · optional",d.ipv6)}
          ${rates(d)}</div>
        ${template?"":`<div data-linux>${text("sshKey","OpenSSH public key · cloud images only","",'placeholder="ssh-ed25519 …"')}</div>`}
        <p>Default networking uses the node profile. Leave IPv4 blank for template pools or DHCP. Enter only an assigned address on the selected managed bridge. IPv6 reservations need stateful DHCPv6. Public connectivity depends on upstream routing. A zero rate means unlimited.</p>
      </details></div>`;
  }
  function bind(f,nodes,d) {
    const el=f.elements, box=f.querySelector("#vmOptions");
    const swap=el.swap;
    swap.value=0;
    swap.closest(".field").hidden=true;
    if(f.elements.poolTemplateId && el.ipv4) el.ipv4.closest(".field").hidden=true;
    const update=()=>{
      const selected=nodes.find(n=>n.id===Number(el.nodeId.value));
      const isIso=el.image.value.startsWith("iso:");
      box.querySelector("[data-install]").hidden=!isIso;
      box.querySelectorAll("[data-linux]").forEach(x=>x.hidden=isIso);
      for(const key of ["username","password","neofetchHost","sshKey","cloudInit"]) {
        if(!el[key])continue;
        el[key].disabled=isIso;
        const field=el[key].closest(".field");
        if(field)field.hidden=isIso;
      }
      el.drivers.disabled=!isIso;
      const driver=el.drivers.options.length?el.drivers.value:d.drivers;
      el.drivers.innerHTML=option("","No second CD")+(selected?.vm?.isos||[]).map(x=>option(x,x,x===driver)).join("");
      const net=el.network.options.length?el.network.value:d.network;
      el.network.innerHTML=option("","Default profile · DHCP")+(selected?.vm?.bridges||[]).map(x=>option(x.name,x.name+" · "+x.ipv4+(x.nat?" · NAT":""),x.name===net)).join("");
      const tip=selected?"":"Select a node for custom networks or a driver ISO.";
      box.querySelector(".vm-note")?.remove();
      const note=document.createElement("p");note.className="vm-note";note.textContent=tip;box.append(note);
    };
    f.querySelector("#winPreset").onclick=()=>{
      for(const [key,min] of Object.entries({cores:2,memory:4096,disk:64})) el[key].value=Math.max(min,Number(el[key].value));
      el.secureBoot.checked=el.tpm.checked=true;
      el.disk.dispatchEvent(new Event("input"));
    };
    el.image.addEventListener("change",update);
    el.nodeId.addEventListener("change",update);
    update();
    return update;
  }
  async function upload(url,file,status,bar) {
    if (!file || file.size<34816 || file.size>16*2**30 || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,94}\.iso$/i.test(file.name))
      throw Error("Choose an ISO up to 16 GiB. Use a simple filename without spaces.");
    const ref=crypto.randomUUID().replaceAll("-","");
    const path=url+"/iso?"+new URLSearchParams({ref,name:file.name,size:file.size});
    bar.hidden=false;bar.value=0;
    try {
      let pos=0;
      while(pos<file.size) {
        status.textContent="Uploading "+file.name+" · "+Math.floor(100*pos/file.size)+"%";
        const body=file.slice(pos,pos+32*2**20);
        const result=await api(path+"&offset="+pos,{method:"POST",headers:{"Content-Type":"application/octet-stream"},body});
        if(result.offset!==pos+body.size)throw Error("Unexpected upload offset");
        pos=result.offset;bar.value=pos/file.size;
      }
    } catch(e) {await post(path+"&abort=1",{}).catch(()=>{});throw e;}
    finally {bar.hidden=true;}
  }
  function node(container,n,a) {
    const info=a.host?.vm;
    const stamp=JSON.stringify([info,a.policy,a.host?.protocol,a.maintenance,a.viewerReady,a.vmImages?.length,a.imageStatus]);
    if(container._busy || container._stamp===stamp)return;
    container._stamp=stamp;
    const ready=info?.kvm&&info.qemu&&info.tested;
    const url="/admin/nodes/"+n.id+"/kvm";
    if(!(a.host?.protocol>=7)){
      container.innerHTML="<h3>KVM virtual machines</h3><p>Connect the v7 agent to check virtualization and manage installation media.</p>";return;
    }
    const expanded=container.querySelector("details")?.open;
    const catalog=a.vmImages.length ? a.vmImages.length+" VM image"+(a.vmImages.length===1?"":"s")+" available on "+info.arch+"." :
      a.host.protocol<8 ? "Update the agent to v8 to discover local VM images." :
      a.imageStatus?.scanning ? "Scanning local and remote VM images…" :
      a.imageStatus?.failed?.length ? "Image lookup failed for "+a.imageStatus.failed.join(", ")+". Check DNS and HTTPS on this node." :
      "No matching VM images. Refresh the catalog under OS images or upload an ISO.";
    container.innerHTML=`<div class="vm-head"><h3>KVM virtual machines</h3>
      ${ready && a.policy.vm && !a.maintenance?`<a href="/admin/create-vps?normal=${n.id}&kind=vm" class="btn vm-primary">Create KVM VPS</a>`:badge("Deployment paused",false)}</div>
      <div class="vm-group">${badge("/dev/kvm",info.kvm)}${badge("QEMU",info.qemu)}${badge("UEFI",info.firmware||info.tested)}${badge("TPM",info.tpm)}${badge("Boot test",info.tested)}${badge("Web display",a.viewerReady)}</div>
      <p>${esc(info.error || (!info.kvm?"The host must expose /dev/kvm. Ask your provider about nested virtualization.":!info.qemu?"LXD has no active QEMU driver. Check the LXD warnings or install the Debian packages below.":!info.tested?"Test a temporary empty VM before deploying. It uses 512 MiB RAM and a 2 GiB disk and is removed afterward.":"Firmware test passed. "+catalog))}</p>
      ${a.viewerReady?"":'<p class="vm-warn">Install spice-html5 on the panel host for graphical access. Serial access is separate.</p>'}
      <div class="actions"><button class="btn ghost" data-k="check">Refresh checks</button>
        ${info.kvm && (!info.qemu||!info.tpm)?'<button class="btn ghost" data-k="install">Install KVM packages</button>':""}
        <button class="btn ghost" data-k="test" ${!info.kvm||!info.qemu?"disabled":""}>Run boot test</button></div>
      <div class="vm-group">${toggle("lxc","Allow LXC",a.policy.lxc)} ${toggle("vm","Allow KVM",a.policy.vm)}
        <button class="btn small ghost" data-k="policy">Save deployment policy</button></div>
      <details ${expanded?"open":""}><summary>ISO library · ${info.isos.length} files</summary>
        <p>Upload an installation or VirtIO ISO up to 16 GiB. The file stays on this node.</p>
        <div class="vm-group"><input type="file" accept=".iso" aria-label="Local ISO"><button class="btn ghost" data-k="upload">Upload ISO</button></div>
        <progress max="1" hidden></progress>
        ${info.isos.map((name,i)=>`<div class="vm-line"><span>${esc(name)}</span><button class="btn ghost small" data-k="remove" data-index="${i}">Remove</button></div>`).join("")}
      </details><p role="status"></p>`;
    container.onclick=async e=>{
      const btn=e.target.closest("[data-k]");
      if(!btn||container._busy)return;
      const action=btn.dataset.k, name=info.isos[Number(btn.dataset.index)];
      const status=container.querySelector("[role=status]");
      const body={action,name};
      if(action==="install"){
        body.confirm=prompt("This installs Debian QEMU, OVMF and swtpm packages and restarts LXD. Stop guests first. Enter "+n.name+" to continue.");
        if(body.confirm!==n.name)return;
      }
      if(action==="remove" && !confirm("Remove "+name+" from this node?"))return;
      if(action==="policy")for(const key of ["vm","lxc"])body[key]=container.querySelector('[name="'+key+'"]').checked;
      container._busy=btn.disabled=true;
      status.textContent="Working…";
      try {
        if(action==="upload")await upload(url,container.querySelector("[type=file]").files[0],status,container.querySelector("progress"));
        else await post(url,body);
        container._stamp=null; status.textContent="Complete. Refreshing node status…";toast("Node updated");
      } catch(err){status.textContent=err.message;toast(err.message,"error");}
      finally{container._busy=btn.disabled=false;}
    };
  }
  function links(id,admin) {
    return `<a class="btn vm-primary" href="/assets/normal-vga.html?id=${id}" target="_blank" rel="noopener">${ico("monitor")} Display</a>
      <a class="btn ghost" href="/assets/normal-terminal.html?type=serial&id=${id}" target="_blank" rel="noopener">Serial</a>
      ${admin?`<button class="btn ghost" data-action="vm-tools" data-id="${id}">VM tools</button>`:""}`;
  }
  async function tools(id) {
    const path="/admin/servers/"+id+"/vm";
    const a=await api(path), s=state.servers.find(x=>x.id===id);
    const button=(op,label,name="")=>`<button type="button" class="btn ghost small" data-op="${op}" data-label="${esc(name)}">${label}</button>`;
    const line=(name,backup)=>`<div class="vm-line"><span>${esc(name)}</span><div class="actions">${button(backup?"recover":"restore","Restore",name)}${button(backup?"dropBackup":"dropSnapshot","Delete",name)}</div></div>`;
    showModal(`<div class="modal-head"><h3>${esc(s.name)} · VM tools</h3><button class="close" data-close>×</button></div>
      <div id="vmTools" class="vm-block"><p>Stop the VM before changing media, restoring, exporting, deleting recovery points or moving it.</p>
        <h3>Installation media</h3>
        ${["panel-cd","panel-drivers"].map((k,i)=>`<div class="vm-line"><span>${i?"Driver CD":"Boot CD"} · ${esc(a.media[k]||"Empty")}</span>${a.media[k]?button("media","Eject",k):""}</div>`).join("")}
        <div class="field"><label>ISO on this node</label><select name="iso">${a.isos.map(x=>option(x,x)).join("")}</select></div>
        <div class="vm-group">${button("media","Boot ISO first","boot")}${button("media","Disk first","disk")}${button("media","Mount drivers","drivers")}</div>
        <details open><summary>Snapshots and backups</summary>
          ${text("label","Recovery label","","maxlength=30")}
          <div class="vm-group">${button("snapshot","Take snapshot")}${button("backup","Export local backup")}</div>
          <p>Snapshots · ${a.snapshots.length}</p>${a.snapshots.map(x=>line(x,false)).join("")}
          <p>Node backups · ${a.backups.length}</p>${a.backups.map(x=>line(x.name,true)).join("")}
        </details><details><summary>Move to another node</summary>
          <p>Cold migration uses an existing trusted LXD remote. Remove fixed addresses, port mappings and media first. The source is kept stopped for recovery. Local backup files stay on the original node.</p>
          <div class="field"><label>Destination</label><select name="destination">${a.destinations.map(n=>option(n.id,n.name)).join("")}</select></div>
          ${text("remote","Trusted LXD remote name")}${button("migrate","Move VM")}
        </details><details><summary>Recent VM operations</summary>${a.jobs.map(j=>`<p>${esc(j.created)} UTC · ${esc(j.action)}</p>`).join("")||"<p>No operations yet.</p>"}</details>
        <p role="status"></p></div>`);
    const box=$("#vmTools"), value=k=>box.querySelector('[name="'+k+'"]').value;
    box.onclick=async e=>{
      const btn=e.target.closest("[data-op]");
      if(!btn||box._busy)return;
      const {op,label}=btn.dataset, data={op};
      if(op==="media"){
        data.name=label.startsWith("panel-")?"":value("iso");
        if(!data.name&&!label.startsWith("panel-"))return toast("Select an ISO","error");
        data.boot=label==="boot";data.drivers=label.includes("drivers");
      } else if(op==="migrate"){data.destination=value("destination");data.remote=value("remote");}
      else data.label=label||value("label");
      if(["restore","recover","dropBackup","dropSnapshot","migrate"].includes(op)){
        data.confirm=prompt("Confirm "+btn.textContent+" "+label+". Restoring replaces the current VM state. Type "+s.name+" to continue.");
        if(data.confirm!==s.name)return;
      }
      box._busy=btn.disabled=true;
      const status=box.querySelector("[role=status]");status.textContent="Working…";
      try{
        const result=await post(path,data);
        toast(result.retained?"Original kept as "+result.retained:"Operation complete");
        if(op==="migrate")location.reload();
        else if(box.isConnected)await tools(id);
      }catch(err){status.textContent=err.message;toast(err.message,"error");}
      finally{box._busy=btn.disabled=false;}
    };
  }
  return {advanced,io,bind,node,links,tools};
})();
