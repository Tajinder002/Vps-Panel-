const Normal = (() => {
  const field = (k, label, v = "", type = "text", more = "") =>
    `<div class="field"><label>${label}</label><input name="${k}" type="${type}" value="${esc(String(v))}" ${more} required></div>`;
  const choice = (k, label, html) =>
    `<div class="field"><label>${label}</label><select required name="${k}">${html}</select></div>`;
  const opt = (v, label, selected = false) =>
    `<option value="${esc(String(v))}" ${selected ? "selected" : ""}>${esc(label)}</option>`;
  const heading = (name) =>
    `<div class="modal-head"><h3>${name}</h3><button class="close" data-close>×</button></div>`;
  const btn = (label, id) =>
    `<button type="button" class="btn ghost" id="${id}">${label}</button>`;
  const submit = (label) =>
    `<button class="btn primary" type="submit">${label}</button>`;
  const post = (url, b, method = "POST") =>
    api(url, { method, body: JSON.stringify(b) });
  async function tracked(url, body, button) {
    const response = await post(url, body);
    if (!response.job) return response;
    const path = "/normal/jobs/" + response.job;
    const deadline = Date.now() + 60 * 60 * 1000;
    while (true) {
      if (Date.now() >= deadline)
        throw new Error("Still waiting after one hour. The job may continue. Check /api" + path + " before retrying.");
      await new Promise(resolve => setTimeout(resolve, 2000));
      let result;
      try {
        result = await api(path, {signal:AbortSignal.timeout(30000)});
      } catch {
        throw new Error("Connection interrupted. Check operation status before retrying at /api" + path);
      }
      if (result.error) throw new Error(result.error);
      if (!result.pending) return result;
      button.textContent = (result.stage || "Running")+" · " + Math.max(0, Math.floor((Date.now()-result.started)/1000)) + "s";
    }
  }
  const branding = spec => `<div class="field">
    <label>Neofetch Host</label>
    <input name="neofetchHost" maxlength="48" value="${esc(spec.neofetchHost ?? "VIP Host")}" placeholder="Automatic detection">
    <p class="small muted">Agent v6 or later installs Neofetch and sets the Host line for root. Leave blank to skip installation and use automatic detection.</p>
  </div>`;
  const startup = (mode) => choice("startup", "After host reboot",
    opt("restore", "Restore previous power state", mode !== "off") +
    opt("off", "Keep stopped", mode === "off"));
  const renew = (checked) =>
    `<label style="display:block;margin:12px 0"><input style="width:auto" type="checkbox" name="autoRenew" ${checked ? "checked" : ""}> Auto-renew for the same duration without charging</label>`;
  const pwd = () =>
    field(
      "password",
      "New Linux password",
      "",
      "password",
      "minlength=10 autocomplete=new-password",
    );
  const options = (users) => users.map((u) => opt(u.id, u.username)).join("");
  const limits = (v = {}, caps = false) =>
    `<div class="form-grid">${[
      ["cores", "CPU cores", 1],
      ["memory", "RAM (MiB)", 1024],
      ["disk", "Disk (GiB)", 5],
      ["swap", "Swap (MiB)", 0],
      ["rate", "Network (Mbit/s, 0 unlimited)", 0],
    ]
      .slice(0, caps ? 3 : 5)
      .map(([k, l, x]) =>
        field(k, l, v[k] ?? (caps ? 0 : x), "number", "min=0"),
      )
      .join("")}</div>`;
  function bind(form, fn) {
    form.onsubmit = async (e) => {
      e.preventDefault();
      const data = Object.fromEntries(new FormData(form));
      const b = e.submitter || form.querySelector("button[type=submit]");
      if (b.disabled) return;
      const label = b.textContent;
      b.textContent = "Working…";
      b.disabled = true;
      try {
        await fn(data, b);
      } catch (e) {
        toast(e.message, "error");
      } finally {
        b.disabled = false;
        b.textContent = label;
      }
    };
  }
  function add() {
    showModal(
      heading("Add node") +
        '<div class="actions">' +
        btn("Proxmox VE", "pveAdd") +
        btn("Normal Node · LXD", "normalAdd") +
        "</div>",
    );
    $("#pveAdd").onclick = pveNodeModal;
    $("#normalAdd").onclick = () => edit();
  }
  function command(result, reenroll = false) {
    const url = location.origin;
    const cmd = `curl -fsS '${url}/normal/install' | ${reenroll ? 'ALPM_REENROLL=1 ' : ''}ALPM_POOL_PERCENT=80 bash -s -- '${url}' '${result.secret}'`;
    showModal(
      heading("Connect Normal Node") +
        (location.protocol === "https:"
          ? `<p>New pools use 80% of free space on /var, leaving at least 5 GiB. Adjust ALPM_POOL_PERCENT from 1 to 90 if needed. Existing pools stay unchanged. Run once as root on your Linux host within 30 minutes. This installs a root service and gives panel admins a host terminal. Keep this command private.</p><textarea readonly style="width:100%;height:120px">${esc(cmd)}</textarea><button class="btn primary" data-copy="${esc(cmd)}">Copy command</button>`
          : "<p>Open the panel over HTTPS, then generate a new command from node details.</p>") +
        ` <a class="btn ghost" href="/admin/nodes/${result.id}">View node</a>`,
    );
  }
  function edit(n) {
    showModal(
      heading(n ? "Edit Normal Node" : "Add Normal Node") +
        `<form id="normalForm">${field("name", "Display name", n?.name || "")}${renderNodeLocationFields(n?.location, n?.country_code, !!n?.muted, "normal")}<p>Allocation limits · 0 uses host capacity</p>${limits(JSON.parse(n?.caps || "{}"), true)}${submit(n ? "Save changes" : "Generate installation command")}</form>`,
    );
    bindNodeLocationHelpers("#normalForm", "normal");
    bind($("#normalForm"), async (b) => {
      b.muted = !!b.muted;
      const result = await post(
        "/admin/nodes/" + (n ? n.id : "normal"),
        b,
        n ? "PATCH" : "POST",
      );
      closeModal();
      await renderPage();
      if (!n) command(result);
    });
  }
  function imageManager(box, nodeId) {
    box.innerHTML = `<div class="page-head"><h3>OS image manager</h3>
      ${btn("Refresh catalog","refreshImages")}</div>
      <p class="muted">VM images start with vm:. Downloads are optional. You can also deploy local VM images directly.</p>
      <div class="form-grid"><div class="field"><label>Search images</label><input id="filterImages" placeholder="Debian, Ubuntu…"></div>
      ${choice("remoteOS","Available on this node","")}</div>
      ${btn("Download","downloadImage")} <span role="status" id="cacheStatus"></span>
      <h4>Local images</h4><div id="localImages"></div>`;
    const select = box.querySelector("select");
    const filter = box.querySelector("#filterImages");
    const list = box.querySelector("#localImages");
    const download = box.querySelector("#downloadImage");
    const status = box.querySelector("#cacheStatus");
    let catalog, running = false;
    function display() {
      const current = select.value;
      const names = catalog.remote.filter(x=>x.toLowerCase().includes(filter.value.trim().toLowerCase()));
      select.innerHTML = opt("",names.length?"Choose an image":"No matching images") +
        names.map(x=>opt(x,x+(catalog.cached.includes(x)?" · cached":""),x===current)).join("");
      select.onchange();
    }
    select.onchange = () => {
      download.disabled = running || !select.value || catalog.cached.includes(select.value);
    };
    filter.oninput = () => { if (catalog) display(); };
    async function run(action, extra={}) {
      if (running) return;
      running = true;
      box.querySelectorAll("button,input,select").forEach(x=>x.disabled=true);
      status.textContent = action==="download" ? "Downloading to the host…" : "Checking images…";
      try {
        const url="/admin/nodes/"+nodeId+"/images";
        if(action!=="list") await tracked(url,{action,...extra},download);
        catalog=await post(url,{action:"list"});
        if (!box.isConnected) return;
        display();
        list.innerHTML = catalog.local.map((x,i)=>`<div class="actions">
          <b>${x.kind==="virtual-machine"?"KVM":"LXC"} · ${esc(x.label)}</b> <code>${esc(x.fingerprint.slice(0,12))}</code>
          ${formatBytes(x.size)} ${x.inUse?"In use":x.removable?btn("Remove","removeImage"+i):"Protected"}</div>`).join("") || "<p>No local images.</p>";
        catalog.local.forEach((x,i)=>{
          if (x.removable) box.querySelector("#removeImage"+i).onclick=()=>{
            if (confirm("Remove this local image copy? "+x.label))
              run("remove",{fingerprint:x.fingerprint});
          };
        });
        status.textContent = catalog.local.length+" local · "+catalog.remote.filter(x=>x.startsWith("vm:")).length+" KVM choices";
      } catch (err) {
        status.textContent = err.message;
      } finally {
        running=false;
        download.textContent="Download";
        box.querySelectorAll("button,input,select").forEach(x=>x.disabled=false);
        select.onchange();
      }
    }
    box.querySelector("#refreshImages").onclick=()=>run("refresh");
    download.onclick=()=>run("download",{image:select.value});
    run("list");
  }
  async function details(c, n) {
    c.innerHTML = `<div class="page-head"><div><h1>${esc(n.name)}</h1><p>Normal Node · LXD · ${esc(n.location || "Location unset")}</p></div><div class="actions">${btn("Edit", "normalEdit")}${btn("New installation command", "normalKey")}${btn("Host terminal", "normalShell")}${btn("OS images","showImages")}<a id="newContainer" class="btn primary" href="/admin/create-vps?normal=${n.id}">Create VPS</a></div></div><section class="panel"><div class="actions"><strong id="nodeMode">Checking maintenance status…</strong><button id="modeToggle" class="btn ghost" disabled>Maintenance</button></div><p>Maintenance pauses new deployments. Existing VPSs and operations continue.</p></section><section class="panel vm-block" id="vmHealth"></section><section class="panel" id="normalStats">Connecting…</section><section class="panel" id="imageManager" hidden></section>`;
    const manager = $("#imageManager");
    $("#showImages").onclick = () => {
      manager.hidden = !manager.hidden;
      if (!manager.hidden && !manager.childElementCount) imageManager(manager,n.id);
    };
    const toggle = $("#modeToggle"), badge = $("#nodeMode"), createLink = $("#newContainer");
    let maintenance, changing=false, version=0;
    function mode(on) {
      maintenance = on;
      badge.textContent = on ? "Maintenance · new deployments paused" : "Maintenance off";
      toggle.textContent = on ? "End maintenance" : "Start maintenance";
      toggle.disabled = changing;
      createLink.style.display = on ? "none" : "";
    }
    toggle.onclick = async () => {
      if (changing) return;
      changing=true;
      version++;
      toggle.disabled=true;
      try {
        const result=await post("/admin/nodes/"+n.id+"/maintenance",{maintenance:!maintenance});
        mode(result.maintenance);
      } catch(err) { toast(err.message,"error"); }
      finally { changing=false; toggle.disabled=false; }
    };
    $("#normalEdit").onclick = () => edit(n);
    $("#normalShell").onclick = () => shell("node", n.id);
    $("#normalKey").onclick = async () => {
      if (confirm("Disconnect the existing agent and revoke its key?"))
        try {
          command(await post("/admin/nodes/" + n.id + "/enroll", {}), true);
        } catch (e) {
          toast(e.message, "error");
        }
    };
    const box = $("#normalStats");
    async function update() {
      if (!box.isConnected) return;
      try {
        const current=version;
        const a = await api("/admin/nodes/" + n.id + "/details"),
          h = a.host;
        Kvm.node($("#vmHealth"),n,a);
        if (!changing && version===current) mode(a.maintenance);
        box.innerHTML = h
          ? `<h3>Online · ${a.items.filter(x=>x.type==="lxc").length} LXC · ${a.items.filter(x=>x.type==="qemu").length} KVM · ${a.images.length+(a.vmImages?.length||0)} images</h3><div class="k2-stats-row">${[
              ["CPU", (h.cpu * 100).toFixed(1) + "% of " + h.cpus + " cores"],
              ["RAM", formatBytes(h.mem) + " / " + formatBytes(h.maxmem)],
              ["Agent protocol", "v" + Number(h.protocol || 0) + (h.protocol >= 8 ? " · VM image discovery enabled" : " · Update needed")],
              ["Host root · free / total", h.hostTotal ? formatBytes(h.hostFree) + " / " + formatBytes(h.hostTotal) : "Update agent"],
              ["LXD pool · free / total", h.protocol < 2 ? "Update agent" : h.maxdisk ? formatBytes(h.freeDisk) + " / " + formatBytes(h.maxdisk) : "Unavailable · check LXD"],
              ["Configured VPS disks", a.allocated + " GiB"],
              ["Operation", a.job ? esc(a.job.operation) + " · " + Math.max(0,Math.floor((Date.now()-a.job.started)/1000)) + "s" : "Idle"],
              [
                "Network",
                "↓ " + formatBytes(h.netin) + " ↑ " + formatBytes(h.netout),
              ],
            ]
              .map(
                ([k, v]) =>
                  '<div class="k2-stat-card"><p>' +
                  k +
                  "</p><b>" +
                  v +
                  "</b></div>",
              )
              .join(
                "",
              )}</div>${h.protocol < 8 && !a.job ? agentUpdate(a.agentChecksum) : ""}${a.items.map((x) => "<p>"+(x.type==="qemu"?"KVM":"LXC")+" · alpm-" + x.vmid + " · " + x.status + " · " + formatBytes(x.mem) + "</p>").join("")}`
          : "Offline · Waiting for the agent to connect.";
      } catch (e) {
        box.textContent = e.message;
      }
      if (box.isConnected) setTimeout(update, 6000);
    }
    await update();
  }
  function agentUpdate(checksum) {
    if (!/^[a-f0-9]{64}$/.test(checksum)) return "";
    const cmd = `(
  set -eu
  cd /opt/alpm-node
  test -s secret && test -s panel && test -f agent.py || exit 1
  tmp=$(mktemp ./agent-update.XXXXXX)
  trap 'rm -f "$tmp"' EXIT
  curl -fsS --proto '=https' --max-time 90 "$(cat panel)/normal/agent" -o "$tmp"
  echo "${checksum}  $tmp" | sha256sum -c -
  /usr/bin/python3 -m py_compile "$tmp"
  cp -p agent.py agent.py.previous
  mv "$tmp" agent.py
  systemctl restart alpm-node
  systemctl is-active alpm-node
)`;
    return `<p>Update to agent v8 for local and remote KVM image discovery. Wait for running jobs to finish, then run this as root on the node host. Restarting the agent disconnects panel terminals.</p>
      <button type="button" class="btn ghost" data-copy="${esc(cmd)}">Copy agent update command</button>`;
  }
  function shell(type, id) {
    const params = new URLSearchParams({type, id});
    window.open("/assets/normal-terminal.html?" + params, "_blank", "noopener");
  }
  async function deploy(c, pve, target) {
    const nodes = (await api("/admin/nodes")).nodes.filter((n) => n.enabled);
    if (!nodes.some((n) => n.kind === "normal")) return pve(c, target);
    const query = new URLSearchParams(location.search);
    const mode = query.get("normal");
    const hasPve = nodes.some((n) => n.kind !== "normal");
    c.innerHTML =
      '<div class="actions" style="margin-bottom:18px">' +
      (hasPve
        ? '<a class="btn ghost" href="/admin/create-vps">Proxmox VE</a>'
        : "") +
      '<a class="btn ghost" href="/admin/create-vps?normal=0">Normal Node · LXC</a><a class="btn vm-primary" href="/admin/create-vps?normal=0&kind=vm">Normal Node · KVM</a></div><div id="deployPanel"></div>';
    const box = $("#deployPanel");
    if (hasPve && mode === null) return pve(box, target);
    const d = await api("/admin/servers/normal");
    const template = d.templates.find(
      (x) => x.id === Number(query.get("template")),
    );
    const spec = template ? JSON.parse(template.lxd) : {};
    const vm = template ? spec.kind==="vm" : query.get("kind")==="vm";
    const sel = template?.node_id || Number(mode);
    box.innerHTML = `<section class="panel"><h2>${vm?"Deploy KVM virtual machine":"Deploy Linux container"}</h2><p>Automatic placement uses available capacity on nodes with the selected image.</p><form id="normalDeploy">
 <div class="form-grid">${choice("nodeId", "Normal Node", opt(0, "Automatic") + d.nodes.map((n) => opt(n.id, n.name + (n.maintenance ? " · maintenance" : n.online ? "" : " · offline"), n.id === sel)).join(""))}${choice("image", "Operating system", "")}${field("name", "Hostname or template name", "", "text", "minlength=2 maxlength=63")}${choice("userId", "Panel owner", options(d.users))}</div>
 ${limits(vm?{cores:2,memory:2048,disk:20,...spec}:spec)}${vm?Kvm.advanced(spec,false):""}${startup(spec.startup)}${branding(spec)}<div class="form-grid">${field("username", "Linux username", "root")}${pwd()}${field("days", "Duration in days · 0 for lifetime", 0, "number", "min=0")}<div class="field"><label>Or set expiry date</label><input name="expiresAt" type="datetime-local"></div></div>
 ${renew(false)}<label><input type="checkbox" id="templateOnly" style="width:auto"> Template only · ignore current capacity</label><p id="osAvailability" role="status"></p><div class="actions">${submit("Create VPS")}<button class="btn ghost" type="submit" formnovalidate id="saveNormal">Save specs as template</button></div><p class="small muted">Templates save the image, resources and startup policy. Edit or deploy saved specs from Templates.</p></form></section>`;
    const form = $("#normalDeploy");
    if (template) {
      const nodeSelect = form.elements.nodeId;
      nodeSelect.value = String(template.node_id);
      nodeSelect.disabled = true;
      nodeSelect.removeAttribute("name");
      const ips = template.ips || [];
      const free = ips.filter(ip => ip.status === "available");
      form.querySelector(".form-grid").insertAdjacentHTML("beforeend", `
        <input type="hidden" name="nodeId" value="${Number(template.node_id)}">
        <input type="hidden" name="poolTemplateId" value="${Number(template.id)}">
        <div class="field"><label>Private IPv4</label>
          <select name="poolIpId">
            ${opt("", ips.length ? (free.length ? "Automatic · " + free[0].ip_address : "Pool exhausted · add IPs first") : "Automatic DHCP")}
            ${free.map(ip => opt(ip.id,ip.ip_address)).join("")}
          </select>
        </div>`);
      if (ips.length && !free.length) form.dataset.exhausted = "1";
    }
    bindDeployment(form, spec, false, undefined, vm ? Kvm.bind(form,d.nodes,spec) : null);
  }
  function bindDeployment(f, spec, templateMode = false, templateId, updateVm) {
    const image = f.elements.image;
    const status = f.querySelector("#osAvailability");
    const create = !templateMode && f.querySelector("button[type=submit]");
    const save = f.querySelector("#saveNormal");
    const templateOnly = f.querySelector("#templateOnly");
    if (templateOnly) templateOnly.onchange = () => schedule();
    let version = 0, timer, submitting = false, preferred = spec.image || "";
    let blocked=false, refreshing=false, refreshNode=null;
    let refresh;
    if (updateVm) {
      // Keep the actual reason next to the OS selector, including on mobile.
      image.setAttribute("aria-describedby",status.id);
      status.className="small vm-note";
      image.parentElement.append(status);
      refresh=document.createElement("button");
      refresh.type="button";
      refresh.className="btn ghost small";
      refresh.textContent="Refresh OS list";
      image.parentElement.append(refresh);
      refresh.onclick=async()=>{
        if (refreshing || submitting) return;
        const id=Number(f.elements.nodeId.value)||refreshNode;
        if (!id) {
          status.textContent="Choose one online Normal Node to refresh its OS list.";
          f.elements.nodeId.focus();
          return;
        }
        clearTimeout(timer);
        ++version;
        refreshing=true;
        buttons();
        refresh.textContent="Refreshing…";
        status.textContent="Scanning local and remote VM images…";
        try {
          await tracked("/admin/nodes/"+id+"/images",{action:"refresh"},refresh);
        } catch(e) {
          toast(e.message,"error");
        } finally {
          refreshing=false;
          refresh.textContent="Refresh OS list";
          schedule();
        }
      };
    }
    image.onchange = () => { preferred = image.value; buttons(); };
    function buttons() {
      const disabled=blocked || refreshing || submitting || !image.value || image.disabled;
      if (create) create.disabled = !!f.dataset.exhausted || templateOnly.checked || disabled;
      save.disabled = disabled;
      if(refresh)refresh.disabled=refreshing || submitting;
    }
    function schedule(delay = 0) {
      clearTimeout(timer);
      const ticket = ++version;
      if (!f.isConnected || submitting || refreshing) return;
      if (delay < 3000) {
        refreshNode=null;
        image.disabled = true;
        image.innerHTML = opt("", "Checking availability…");
        buttons();
      }
      timer = setTimeout(async () => {
        if (!f.isConnected || submitting) return;
        const params = new URLSearchParams();
        if (updateVm) params.set("kind","vm");
        if (templateMode || templateOnly.checked) params.set("template","1");
        if (f.elements.neofetchHost?.value.trim()) params.set("neofetchHost","1");
        for (const key of ["nodeId","cores","memory","disk"])
          params.set(key, f.elements[key].value);
        let retry=15000;
        try {
          const data = await api("/admin/servers/normal/images?" + params);
          const {images,reason,preview=[],scanning=false}=data;
          if (ticket !== version || submitting) return;
          const choices=images.length ? images : preview;
          refreshNode=data.refreshNode;
          if(scanning && !images.length) retry=3000;
          const current = [...image.options].slice(1).map(x=>x.value);
          const prompt=images.length ? "Select an OS" : preview.length ? "Preview only · deployment blocked" :
            scanning ? "Scanning VM images…" : updateVm ? "No VM images available" : "No available OS";
          if (image.disabled || blocked !== (images.length === 0) || JSON.stringify(current)!==JSON.stringify(choices)) {
            image.innerHTML = opt("",prompt) + choices.map(x=>opt(x,x
              .replace(/^vm:local:/,"Local VM · ").replace(/^vm:canonical:/,"KVM · ")
              .replace(/^vm:/,"KVM · ").replace(/^iso:/,"ISO · "),x===preferred)).join("");
          }
          blocked=!images.length;
          image.disabled = !choices.length;
          if(updateVm)updateVm();
          status.textContent = reason || (preferred && !images.includes(preferred)
            ? "The previous OS is unavailable. Choose another." : "");
        } catch (err) {
          if (ticket !== version || submitting) return;
          image.innerHTML = opt("", "Could not verify images");
          image.disabled = true;
          status.textContent = err.message;
        }
        buttons();
        schedule(retry);
      }, delay);
    }
    f.elements.nodeId.onchange = () => schedule();
    if (f.elements.neofetchHost) f.elements.neofetchHost.onchange = () => schedule();
    for (const key of ["cores","memory","disk"])
      f.elements[key].oninput = () => schedule(300);
    schedule();
    bind(f, async (b, button) => {
      if (blocked || refreshing || submitting || !image.value || image.disabled || ((templateMode || templateOnly.checked) && button !== save)) return;
      submitting = true;
      clearTimeout(timer);
      ++version;
      buttons();
      try {
        if(updateVm) {
          b.kind="vm";
          for(const k of ["secureBoot","tpm","cloudInit"]) b[k]=!!b[k];
          if(button.id==="saveNormal") {delete b.ipv4;delete b.ipv6;delete b.sshKey;}
        }
        b.autoRenew = !!b.autoRenew;
        b.saveTemplate = button.id === "saveNormal";
        if (templateId) b.updateTemplateId = templateId;
        if (b.expiresAt) b.expiresAt = new Date(b.expiresAt).toISOString();
        const r = await tracked("/admin/servers/normal", b, button);
        location.href = b.saveTemplate ? "/admin/templates" : "/servers/" + r.id;
      } finally {
        submitting = false;
        setTimeout(() => schedule(), 0);
      }
    });
  }
  async function manage(id, reinstall = false) {
    const url = "/servers/" + id + "/",
      { spec: d, images, autoRenew, listeners=[], addresses=[] } = await api(url + "normal");
    const admin = state.user.role === "admin";
    const box = $("#normalManage");
    if (!box) return;
    const vm=d.kind==="vm";
    if (reinstall && d.iso) {
      box.innerHTML=`<div class="vm-block"><h3>Reinstall from ISO</h3><p>Back up the disk and stop the VM. ${admin?"Use VM tools to mount a boot ISO, then start the VM and open Display.":"Ask your administrator to mount installation media."} Reinstalling can erase files.</p>${Kvm.links(id,admin)}</div>`;
      return;
    }
    if (reinstall) {
      box.innerHTML = `<form class="panel" id="nReinstall"><h3>Reinstall Linux</h3><p>This permanently erases guest data. Back up important files first.</p>${choice("image", "Image", images.map((x) => opt(x, x, x === d.image)).join(""))}${pwd()}${submit("Erase and reinstall")}</form>`;
      bind($("#nReinstall"), async (b, button) => {
        if (confirm("Erase all guest files and reinstall?")) {
          await tracked(url + "reinstall", b, button);
          location.reload();
        }
      });
      return;
    }
    const users = admin ? (await api("/admin/servers/normal")).users : [];
    box.innerHTML = `<div class="panel"><h3>${esc(d.image)} · ${esc(d.iso?"Manual installation":d.username)}</h3>
 ${vm?`<div class="vm-block"><div class="vm-head"><span class="vm-badge">KVM · UEFI</span>${Kvm.links(id,admin)}</div>
 <p>${d.iso?"Use Display to finish the installation. Eject installation media in VM tools. For Windows, configure RDP inside a supported edition.":"Linux terminal and password changes require a running LXD guest agent."}</p>
 <p>Addresses · ${esc(addresses.join(", ")||"No guest addresses reported")}</p>
 ${d.loginPending?'<p class="vm-warn">Guest login setup is pending. Once the guest agent starts, set a password below.</p>':""}
 ${d.networkPending?'<p class="vm-warn">The guest has not confirmed its reserved address. Check DHCP in the guest.</p>':""}</div>`:""}${d.ipv4 ? `<p>Reserved IPv4 <code>${esc(d.ipv4)}</code></p>` : ""}<p id="passwordNote">Start the VPS before changing its password.</p><form id="nPassword">${pwd()}${submit("Change password")}</form>
 ${
   admin
     ? `<hr><form id="nNeofetch">
       <h3>VPS branding</h3>
       ${d.neofetchPending ? '<p role="alert">Neofetch setup is incomplete. Check network access and available disk space, then apply the label again.</p>' : ""}
       ${branding(d)}${submit("Apply Neofetch Host")}
       <p class="small muted">Apply while the VPS is running. No restart needed.</p>
     </form><hr><form id="nEdit"><h3>Resource limits</h3><p>Saving restarts a running guest. Disk size can only increase.</p>${limits(d)}${vm?Kvm.io(d):""}${startup(d.startup)}${renew(autoRenew)}${submit("Apply limits")}</form>
 <hr><form id="nOwner">${choice("userId", "Transfer ownership", options(users))}${submit("Transfer VPS")}</form>
 <hr><h3>Port forwarding</h3><p>${vm?"NAT forwarding requires a reserved guest IPv4 and a compatible LXD network. Use port 0 to allocate automatically. SSH uses TCP 22 and RDP uses TCP 3389.":"Opens the node port on all interfaces of the chosen family."} Upstream NAT and firewalls still apply.</p>
 ${d.ports.map((p, i) => `<p>${p.proto} · IPv${p.ipv6 ? 6 : 4} · ${esc(p.listen||"")} ${p.host} → ${p.guest} ${btn("Remove", "drop" + i)}</p>`).join("")}
 <form id="nForward"><div class="form-grid">${choice("proto", "Protocol", opt("tcp", "TCP") + opt("udp", "UDP"))}${vm?choice("listen","Node IPv4",listeners.map(x=>opt(x,x)).join("")):choice("family", "Listen on", opt("4", "IPv4") + opt("6", "IPv6"))}${field("host", "Node port", vm?0:"", "number", vm?"min=0 max=65535":"min=1024 max=65535")}${field("guest", "Guest port", "", "number", "min=1 max=65535")}</div>${submit("Add forward")}</form>`
     : ""
 }</div>`;
    if(vm && admin) $("#nEdit").elements.swap.closest(".field").hidden=true;
    if(d.iso) for (const k of ["#nPassword","#nNeofetch","#passwordNote"]) if($(k))$(k).hidden=true;
    for (const op of admin
      ? ["Password", "Edit", "Forward", "Owner", "Neofetch"]
      : ["Password"])
      bind($("#n" + op), async (b) => {
        if (
          op === "Owner" &&
          !confirm("Give this user access to all files in this VPS?")
        )
          return;
        if (op === "Password") {
          const {status} = await api(url + "status");
          if (status.status === "stopped") {
            if (!confirm("Start this VPS and leave it running to change its password?")) return;
            await post(url + "action", {action:"start"});
          }
        }
        await post(url + op.toLowerCase(), {
          ...b,
          autoRenew: !!b.autoRenew,
          ipv6: b.family === "6",
        });
        toast("Updated");
        await manage(id);
      });
    if (admin)
      d.ports.forEach(
        (p, i) =>
          ($("#drop" + i).onclick = async () => {
            try {
              await post(url + "forward", { ...p, remove: true });
              await manage(id);
            } catch (e) {
              toast(e.message, "error");
            }
          }),
      );
  }
  async function poolModal(id) {
    const url = "/admin/normal-pools/" + Number(id);
    showModal(heading("Private IPv4 Pool") + '<p id="poolLoading">Checking LXD bridge…</p>');
    const loading = $("#poolLoading");
    let data;
    try { data = await api(url); }
    catch (err) { loading.textContent = err.message; return; }
    if (!loading.isConnected) return;
    const {bridge,ips,error} = data;
    showModal(`${heading("Private IPv4 Pool")}
      ${bridge ? `<p><b>${esc(bridge.name)}</b> · ${esc(bridge.subnet)} · Gateway ${esc(bridge.gateway)}</p>
        <form id="addNormalIps"><div class="field"><label>Free private IPv4 addresses, one per line or comma-separated</label>
          <textarea name="ips" required rows="4" style="width:100%"></textarea></div>
          ${submit("Add to Pool")}</form>` : `<p role="alert">${esc(error)}</p>`}
      <p class="muted small">Use addresses reserved for these containers on the bridge. An empty pool uses DHCP. Assigned addresses are released when the VPS is deleted.</p>
      <div style="max-height:35vh;overflow:auto">${ips.map(ip => `
        <div class="actions" style="justify-content:space-between;padding:8px 0">
          <code>${esc(ip.ip_address)}</code>
          ${ip.status === "used" ? `<span>Assigned · ${esc(ip.assigned_server_name)}</span>` :
            `<button class="btn small ghost" data-remove-ip="${ip.id}">Remove</button>`}
        </div>`).join("")}</div>`);
    async function refreshPool() {
      await renderPage();
      await poolModal(id);
    }
    const form = $("#addNormalIps");
    if (form) bind(form, async b => {
      await post(url,b);
      await refreshPool();
    });
    for (const button of document.querySelectorAll("#modalRoot [data-remove-ip]")) {
      button.onclick = async () => {
        button.disabled = true;
        try {
          await api(url + "/" + button.dataset.removeIp,{method:"DELETE"});
          await refreshPool();
        } catch (err) { button.disabled = false; toast(err.message,"error"); }
      };
    }
  }

  async function templateModal(id, vm=false) {
    const d = await api("/admin/servers/normal");
    const template = d.templates.find(t => t.id === Number(id));
    if (id && !template) throw new Error("This template no longer exists.");
    const spec = template ? JSON.parse(template.lxd) : {};
    const sel = template?.node_id || 0;
    if (template) vm=spec.kind==="vm";
    showModal(`${heading((template?"Edit ":"Create ")+(vm?"KVM":"LXD")+" Template")}
      <form id="normalTemplate">
       <div class="form-grid">${choice("nodeId", "Normal Node", opt(0, "Automatic") + d.nodes.map((n) => opt(n.id, n.name + (n.maintenance ? " · maintenance" : n.online ? "" : " · offline"), n.id === sel)).join(""))}${choice("image", "Operating system", "")}${field("name", "Template name", template?.name || "", "text", "minlength=2 maxlength=63")}</div>
      ${limits(vm?{cores:2,memory:2048,disk:20,...spec}:spec)}${vm?Kvm.advanced(spec,true):""}${startup(spec.startup)}${branding(spec)}
      <p id="osAvailability" role="status"></p>
      <div class="actions"><button class="btn primary" type="submit" id="saveNormal">Save Template</button>
      <button type="button" class="btn ghost" data-close>Cancel</button></div></form>`);
    bindDeployment($("#normalTemplate"), spec, true, template?.id, vm ? Kvm.bind($("#normalTemplate"),d.nodes,spec) : null);
  }
  return { add, edit, details, deploy, shell, manage, templateModal, poolModal };
})();
