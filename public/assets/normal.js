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
      button.textContent = "Running · " + Math.max(0, Math.floor((Date.now()-result.started)/1000)) + "s";
    }
  }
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
        field(k, l, v[k] ?? (caps ? 0 : x), "number", "min=" + (caps ? 0 : ({cores:1,memory:128,disk:1}[k] || 0))),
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
    box.innerHTML = `<div class="modal-head"><h3 id="imageTitle">OS image manager</h3>
        <button type="button" class="close" id="closeImages" aria-label="Close image manager" autofocus>×</button></div>
      <p class="muted">Download an image to this node. Only unused private copies downloaded here can be removed.</p>
      <div class="form-grid" style="margin-top:16px">
        <div class="field"><label for="filterImages">Search images</label>
          <input id="filterImages" placeholder="Debian, Ubuntu…"></div>
        <div class="field"><label for="remoteOS">Available on this node</label>
          <select id="remoteOS" name="remoteOS"></select></div>
      </div>
      <div class="actions">${btn("Download","downloadImage")}${btn("Refresh catalog","refreshImages")}
        <button type="button" id="retryImages" class="btn ghost hidden">Retry loading</button></div>
      <p role="status" id="cacheStatus" style="margin:14px 0;overflow-wrap:anywhere"></p>
      <h4>Local images</h4><div id="localImages"></div>`;
    box.querySelector("#closeImages").onclick = () => box.close();
    const retry = box.querySelector("#retryImages");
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
      download.disabled = running || !catalog || !select.value || catalog.cached.includes(select.value);
    };
    filter.oninput = () => { if (catalog) display(); };
    async function run(action, extra={}) {
      if (running) return;
      running = true;
      retry.classList.add("hidden");
      box.querySelectorAll("button:not(#closeImages),input,select").forEach(x=>x.disabled=true);
      status.textContent = {list:"Loading images…", refresh:"Refreshing catalog…",
        download:"Downloading to the host…", remove:"Removing image…"}[action];
      try {
        const url="/admin/nodes/"+nodeId+"/images";
        if(action!=="list") await tracked(url,{action,...extra},download);
        const result = await api(url, {
          method:"POST", body:JSON.stringify({action:"list"}), signal:AbortSignal.timeout?.(30000)
        });
        if (![result?.remote, result?.local, result?.cached].every(Array.isArray))
          throw new Error("Invalid image catalog. Check the node agent.");
        catalog = result;
        if (!box.isConnected) return;
        display();
        list.innerHTML = catalog.local.map((x,i)=>`<div class="actions">
          <b>${esc(x.label)}</b> <code>${esc(x.fingerprint.slice(0,12))}</code>
          ${formatBytes(x.size)} ${x.inUse?"In use":x.removable?btn("Remove","removeImage"+i):"Protected"}</div>`).join("") || "<p>No local container images.</p>";
        catalog.local.forEach((x,i)=>{
          if (x.removable) box.querySelector("#removeImage"+i).onclick=()=>{
            if (confirm("Remove this local image copy? "+x.label))
              run("remove",{fingerprint:x.fingerprint});
          };
        });
        status.textContent = catalog.local.length+" local · "+catalog.remote.length+" remote aliases";
      } catch (err) {
        catalog = null;
        select.innerHTML = opt("", "Images unavailable");
        list.replaceChildren();
        retry.classList.remove("hidden");
        status.textContent = err.name === "TimeoutError" ? "Loading images timed out. Check the node connection." : err.message;
      } finally {
        running=false;
        download.textContent="Download";
        box.querySelectorAll("button,input,select").forEach(x=>x.disabled=false);
        filter.disabled = select.disabled = !catalog;
        select.onchange();
      }
    }
    box.querySelector("#refreshImages").onclick=()=>run("refresh");
    download.onclick=()=>run("download",{image:select.value});
    retry.onclick = () => run("list");
    return () => run("list");
  }
  async function details(c, n) {
    c.innerHTML = `<div class="page-head" style="flex-wrap:wrap;gap:12px;overflow-wrap:anywhere"><div style="min-width:0"><h1>${esc(n.name)}</h1><p>Normal Node · LXD · ${esc(n.location || "Location unset")}</p></div><div class="actions" style="flex-wrap:wrap;max-width:100%">${btn("Edit", "normalEdit")}${btn("New installation command", "normalKey")}${btn("Host terminal", "normalShell")}${btn("OS images","showImages")}<a id="newContainer" style="display:none" class="btn primary" href="/admin/create-vps?normal=${n.id}">Create VPS</a></div></div><section class="panel"><div class="actions"><strong id="nodeMode">Checking maintenance status…</strong><button id="modeToggle" class="btn ghost" disabled>Maintenance</button></div><p>Maintenance pauses new deployments. Existing VPSs and operations continue.</p></section><section class="panel" id="normalStats">Connecting…</section><dialog class="modal modal-deploy" id="imageManager" aria-labelledby="imageTitle" style="color:var(--text);margin:auto;overscroll-behavior:contain"></dialog>`;
    const manager = $("#imageManager");
    const openImages = $("#showImages");
    openImages.setAttribute("aria-haspopup", "dialog");
    openImages.setAttribute("aria-controls", manager.id);
    // Keep one controller per node so reopening during a download rejoins it.
    let loadImages;
    openImages.onclick = () => {
      loadImages ??= imageManager(manager,n.id);
      manager.showModal();
      manager.scrollTop = 0;
      loadImages();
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
      if (document.hidden) return setTimeout(update,6000);
      try {
        const current=version;
        const a = await api("/admin/nodes/" + n.id + "/details"),
          h = a.host;
        if (!changing && version===current) mode(a.maintenance);
        box.innerHTML = h
          ? `<h3>Online · ${a.items.length} containers · ${a.images.length} images</h3><div class="k2-stats-row">${[
              ["CPU", (h.cpu * 100).toFixed(1) + "% of " + h.cpus + " cores"],
              ["RAM", formatBytes(h.mem) + " / " + formatBytes(h.maxmem)],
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
              )}</div>${a.items.map((x) => "<p>alpm-" + x.vmid + " · " + x.status + " · " + formatBytes(x.mem) + "</p>").join("")}`
          : "Offline · Waiting for the agent to connect.";
      } catch (e) {
        box.textContent = e.message;
      }
      if (box.isConnected) setTimeout(update, 6000);
    }
    await update();
  }
  function shell(type, id) {
    const params = new URLSearchParams({type, id});
    window.open("/assets/normal-terminal.html?" + params, "_blank", "noopener");
  }
  const rack = `<svg aria-hidden="true" viewBox="0 0 136 100" width="122" height="90" fill="none">
    <g stroke="#5edec3" opacity=".19"><path d="m0 61 65 35 70-37M0 74l48 26m40 0 47-26M22 40l99 54M11 95l99-54"/></g>
    ${[30,15,0].map(y=>`<g transform="translate(0 ${y})" stroke="#5cb7b5" stroke-linejoin="round">
    <path d="M23 28 68 5l45 23v11L68 62 23 39Z" fill="#143035"/>
    <path d="M68 51 23 28 68 5l45 23Z" fill="#254c53"/><path d="M68 51v11l45-23V28Z" fill="#0b2329"/>
    <path d="m30 37 3 1.5m4 2 3 1.5" stroke="#78f9cd" stroke-width="2.6" stroke-linecap="round"/>
    <path d="m78 51 26-13" stroke="#468584" stroke-width="2"/></g>`).join("")}
    <path d="M55 28 68 21l13 7-13 7Z" fill="#5edec3" stroke="#a7ffe5"/></svg>`;
  function summary(actions) {
    return `<aside class="deploy-summary"><div class="deploy-hero"><div><small>DEPLOYMENT</small><h3>Summary</h3></div>${rack}</div>
      <dl>${[["name","Hostname"],["nodeId","Node"],["image","OS image"],["cores","CPU"],["memory","Memory"],["disk","Storage"],["userId","Owner"]].map(([key,label])=>
        `<div><dt>${label}</dt><dd data-summary="${key}">—</dd></div>`).join("")}</dl>
      <div class="deploy-actions">${actions}</div></aside>`;
  }
  function bindSummary(f) {
    const items = f.querySelectorAll("[data-summary]");
    function refresh() {
      for (const item of items) {
        const key = item.dataset.summary;
        const el = f.elements[key] || (key === "image" && f.elements.templateId);
        const value = el?.value?.trim();
        const unit = {cores:" vCPU", memory:" MiB", disk:" GiB"}[key] || "";
        item.textContent = !value ? "—" : key === "memory" && value % 1024 === 0 ?
          value/1024 + " GiB" : (el.selectedOptions?.[0]?.text || value) + unit;
        item.parentElement.hidden = key === "userId" && !!f.querySelector("#templateOnly")?.checked;
      }
    }
    f.addEventListener("click",refresh);
    f.addEventListener("input",refresh);
    f.addEventListener("change",refresh);
    refresh();
    return refresh;
  }
  function styleProxmox(f) {
    f.classList.add("deploy-layout");
    const fields = document.createElement("div");
    fields.className = "deploy-fields";
    const actions = f.querySelector("#createSubmitBtn").parentElement;
    const notice = f.querySelector("#createProgressNotice");
    fields.append(...f.children);
    f.append(fields);
    f.insertAdjacentHTML("beforeend",summary(""));
    f.querySelector(".deploy-actions").append(actions,notice);
    const titles = ["Container image","Node & ownership","Compute","Storage","Network","DNS","Root access","Security","Plan duration","Startup"];
    fields.querySelectorAll(":scope > .panel").forEach((panel,i)=>{
      const h = panel.querySelector("h3");
      if (!h) return;
      const label = titles[i] || h.textContent.replace(/^\d+\.\s*/,"");
      h.textContent = label;
      h.dataset.step = String(i+1).padStart(2,"0");
    });
    bindSummary(f);
  }
  async function deploy(c, pve, target) {
    const nodes = (await api("/admin/nodes")).nodes.filter((n) => n.enabled);
    if (!nodes.some((n) => n.kind === "normal")) return pve(c, target);
    const query = new URLSearchParams(location.search);
    const mode = query.get("normal");
    const hasPve = nodes.some((n) => n.kind !== "normal");
    c.innerHTML =
      '<div class="deploy-switch">' +
      (hasPve
        ? '<a class="btn ghost" href="/admin/create-vps">Proxmox VE</a>'
        : "") +
      '<a class="btn ghost" href="/admin/create-vps?normal=0">Normal Node · LXD</a></div><div id="deployPanel"></div>';
    const box = $("#deployPanel");
    box.previousElementSibling.querySelectorAll("a").forEach(link=>{
      link.classList.toggle("current",Boolean(link.search) === (!hasPve || mode !== null));
    });
    if (hasPve && mode === null) return pve(box, target);
    const d = await api("/admin/servers/normal");
    const template = d.templates.find(
      (x) => x.id === Number(query.get("template")),
    );
    const spec = template ? JSON.parse(template.lxd) : {};
    const sel = template?.node_id || Number(mode);
    const heading = (step,title) => `<h3 data-step="${step}">${title}</h3>`;
    box.innerHTML = `<div class="deploy-title"><div><h1>Deploy Linux container</h1>
      <p>Choose a node and OS, then set the resources for this VPS.</p></div>
      <a class="btn ghost" href="/admin/templates">Templates ↗</a></div>
      <form id="normalDeploy" class="deploy-layout">
        <div class="deploy-fields">
          <section>${heading("01","Placement & identity")}
            <div class="form-grid">
            ${choice("nodeId","Normal Node",opt(0,"Automatic placement") + d.nodes.map(n=>opt(n.id,n.name + (n.maintenance ? " · maintenance" : n.online ? "" : " · offline"),n.id===sel)).join(""))}
            ${choice("image","Operating system","")}
            ${field("name","Hostname","","text",'placeholder="web-01" minlength="2" maxlength="63" pattern="[a-zA-Z][a-zA-Z0-9\\-]{0,61}[a-zA-Z0-9]"')}
            ${choice("userId","Panel owner",options(d.users))}
            </div>
            <p id="osAvailability" role="status"></p>
          </section>
          <section>${heading("02","Compute & storage")}
            <div class="deploy-presets" aria-label="Resource presets">
              ${[[1,1024,5],[2,4096,20],[2,8192,40]].map(([cpu,ram,disk])=>`<button type="button" data-spec="${cpu},${ram},${disk}"><strong>${ram/1024} GiB</strong><span>${cpu} vCPU · ${disk} GiB disk</span></button>`).join("")}
            </div>
            ${limits(spec)}
            <p class="deploy-hint">Set the network limit to 0 for unlimited bandwidth.</p>
          </section>
          <section>${heading("03","Startup & access")}${startup(spec.startup)}
          <div id="deployAccess">
            <div class="form-grid">${field("username","Linux username","root")}${pwd()}</div>
            <p class="deploy-hint">Use a password of 10–128 characters without colons.</p>
            <div class="form-grid">${field("days","Duration in days · 0 for lifetime",0,"number","min=0 max=36500")}
            <div class="field"><label>Or set expiry date</label><input name="expiresAt" type="datetime-local"></div></div>
            ${renew(false)}
          </div></section>
        </div>
        ${summary(`<label class="deploy-check"><input type="checkbox" id="templateOnly"> Template only</label>
          <p id="templateHelp" class="deploy-hint" hidden>Skip capacity checks and save the configuration without credentials.</p>
          ${submit("Create VPS")}<button class="btn ghost" type="submit" formnovalidate id="saveNormal">Save as template</button>`)}
      </form>`;
    const f = $("#normalDeploy");
    const image = f.elements.image;
    const status = f.querySelector("#osAvailability");
    const create = f.querySelector("button[type=submit]");
    const save = f.querySelector("#saveNormal");
    const templateOnly = f.querySelector("#templateOnly");
    for (const label of f.querySelectorAll(".field > label")) {
      const input = label.nextElementSibling;
      if (!input?.name) continue;
      input.id = "deploy-" + input.name;
      label.htmlFor = input.id;
    }
    const refresh = bindSummary(f);
    const presets = f.querySelectorAll("[data-spec]");
    function syncPresets() {
      const spec = ["cores","memory","disk"].map(key=>f.elements[key].value).join(",");
      for (const btn of presets) btn.setAttribute("aria-pressed",String(btn.dataset.spec === spec));
    }
    for (const btn of presets) btn.onclick = () => {
      const values = btn.dataset.spec.split(",");
      ["cores","memory","disk"].forEach((key,i)=>f.elements[key].value=values[i]);
      schedule();
    };
    templateOnly.onchange = () => {
      f.querySelector("#deployAccess").hidden = templateOnly.checked;
      f.querySelector("#templateHelp").hidden = !templateOnly.checked;
      f.elements.userId.closest(".field").hidden = templateOnly.checked;
      create.hidden = templateOnly.checked;
      save.classList.toggle("primary",templateOnly.checked);
      save.classList.toggle("ghost",!templateOnly.checked);
      schedule();
    };
    let version = 0, timer, submitting = false, preferred = spec.image || "";
    image.onchange = () => { preferred = image.value; buttons(); };
    function buttons() {
      refresh();
      syncPresets();
      create.disabled = templateOnly.checked || submitting || !image.value || image.disabled;
      save.disabled = submitting || !image.value || image.disabled;
    }
    function schedule(delay = 0) {
      clearTimeout(timer);
      const ticket = ++version;
      if (!f.isConnected || submitting) return;
      if (delay !== 15000) {
        status.textContent = "";
        image.disabled = true;
        image.innerHTML = opt("", "Checking availability…");
        buttons();
      }
      timer = setTimeout(async () => {
        if (!f.isConnected || submitting) return;
        if (document.hidden && delay === 15000) return schedule(15000);
        const params = new URLSearchParams();
        if (templateOnly.checked) params.set("template","1");
        for (const key of ["nodeId","cores","memory","disk"])
          params.set(key, f.elements[key].value);
        try {
          const {images,reason} = await api("/admin/servers/normal/images?" + params);
          if (ticket !== version || submitting) return;
          const current = [...image.options].slice(1).map(x=>x.value);
          if (image.disabled || JSON.stringify(current)!==JSON.stringify(images)) {
            image.innerHTML = opt("", images.length ? "Select an OS" : "No available OS") +
              images.map(x=>opt(x,x,x===preferred)).join("");
          }
          image.disabled = !images.length;
          status.textContent = reason || (preferred && !images.includes(preferred)
            ? "The previous OS is unavailable. Choose another." : "");
        } catch (err) {
          if (ticket !== version || submitting) return;
          image.innerHTML = opt("", "Could not verify images");
          image.disabled = true;
          status.textContent = err.message;
        }
        buttons();
        schedule(15000);
      }, delay);
    }
    f.elements.nodeId.onchange = () => schedule();
    for (const key of ["cores","memory","disk"])
      f.elements[key].oninput = () => schedule(300);
    schedule();
    bind(f, async (b, button) => {
      if (submitting || !image.value || image.disabled || (templateOnly.checked && button !== save)) return;
      if (button === save) {
        for (const key of ["name","cores","memory","disk","swap","rate"])
          if (!f.elements[key].reportValidity()) return;
        for (const key of ["userId","username","password","days","expiresAt","autoRenew"]) delete b[key];
      }
      submitting = true;
      clearTimeout(timer);
      ++version;
      buttons();
      try {
        b.autoRenew = !!b.autoRenew;
        b.saveTemplate = button.id === "saveNormal";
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
      { spec: d, images, autoRenew } = await api(url + "normal");
    const admin = state.user.role === "admin";
    const box = $("#normalManage");
    if (!box) return;
    if (reinstall) {
      if (!images.length) {
        box.innerHTML = '<section class="panel"><h3>Reinstall Linux</h3><p role="status">No OS images available. Check node connectivity and refresh the OS image manager.</p></section>';
        return;
      }
      const prompt = images.includes(d.image) ? "" : opt("", "Current OS unavailable · choose a replacement");
      box.innerHTML = `<form class="panel" id="nReinstall"><h3>Reinstall Linux</h3><p>This permanently erases container data. Back up important files first.</p>${choice("image", "Image", prompt + images.map((x) => opt(x, x, x === d.image)).join(""))}${pwd()}${submit("Erase and reinstall")}</form>`;
      bind($("#nReinstall"), async (b, button) => {
        if (confirm("Erase all container files and install " + b.image + "?")) {
          await tracked(url + "reinstall", b, button);
          location.reload();
        }
      });
      return;
    }
    const users = admin ? (await api("/admin/servers/normal")).users : [];
    box.innerHTML = `<div class="panel"><h3>${esc(d.image)} · ${esc(d.username)}</h3><p>Start the VPS before changing its password.</p><form id="nPassword">${pwd()}${submit("Change password")}</form>
 ${
   admin
     ? `<hr><form id="nEdit"><h3>Resource limits</h3><p>Saving restarts a running container. Disk size can only increase.</p>${limits(d)}${startup(d.startup)}${renew(autoRenew)}${submit("Apply limits")}</form>
 <hr><form id="nOwner">${choice("userId", "Transfer ownership", options(users))}${submit("Transfer VPS")}</form>
 <hr><h3>Port forwarding</h3><p>Opens the node port on all interfaces of the chosen family. Upstream NAT and firewalls still apply.</p>
 ${d.ports.map((p, i) => `<p>${p.proto} · IPv${p.ipv6 ? 6 : 4} · ${p.host} → ${p.guest} ${btn("Remove", "drop" + i)}</p>`).join("")}
 <form id="nForward"><div class="form-grid">${choice("proto", "Protocol", opt("tcp", "TCP") + opt("udp", "UDP"))}${choice("family", "Listen on", opt("4", "IPv4") + opt("6", "IPv6"))}${field("host", "Node port", "", "number", "min=1024 max=65535")}${field("guest", "Container port", "", "number", "min=1 max=65535")}</div>${submit("Add forward")}</form>`
     : ""
 }</div>`;
    for (const op of admin
      ? ["Password", "Edit", "Forward", "Owner"]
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
  function templates(c, list) {
    c.insertAdjacentHTML(
      "afterbegin",
      `<section class="panel" style="margin-bottom:18px"><div class="page-head"><h3>Normal Node templates</h3><a class="btn ghost" href="/admin/create-vps?normal=0">New LXD template</a></div>${list.map((t) => `<div class="actions"><b>${esc(t.name)}</b> · ${esc(t.template_source)} · ${t.cores} CPU · ${t.memory} MiB · ${t.disk_size} GiB <a class="btn primary" href="/admin/create-vps?normal=${t.node_id}&template=${t.id}">Use template</a>${btn("Delete", "removeTemplate" + t.id)}</div>`).join("")}</section>`,
    );
    for (const t of list)
      $("#removeTemplate" + t.id).onclick = async () => {
        if (confirm("Delete this template?"))
          try {
            await api("/admin/templates/" + t.id, { method: "DELETE" });
            await renderPage();
          } catch (e) {
            toast(e.message, "error");
          }
      };
  }
  return { add, edit, details, deploy, shell, manage, templates, styleProxmox };
})();
