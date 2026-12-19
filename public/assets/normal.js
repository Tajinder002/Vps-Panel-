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
    while (true) {
      await new Promise(resolve => setTimeout(resolve, 2000));
      let result;
      try {
        result = await api(path);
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
      <p class="muted">Download an image to this host before deployment. Only unused private copies downloaded here can be removed.</p>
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
    c.innerHTML = `<div class="page-head"><div><h1>${esc(n.name)}</h1><p>Normal Node · LXD · ${esc(n.location || "Location unset")}</p></div><div class="actions">${btn("Edit", "normalEdit")}${btn("New installation command", "normalKey")}${btn("Host terminal", "normalShell")}${btn("OS images","showImages")}<a id="newContainer" class="btn primary" href="/admin/create-vps?normal=${n.id}">Create VPS</a></div></div><section class="panel"><div class="actions"><strong id="nodeMode">Checking maintenance status…</strong><button id="modeToggle" class="btn ghost" disabled>Maintenance</button></div><p>Maintenance pauses new deployments. Existing VPSs and operations continue.</p></section><section class="panel" id="normalStats">Connecting…</section><section class="panel" id="imageManager" hidden></section>`;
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
    const host = type === "node";
    showModal(
      heading(host ? "Host terminal · root" : "Container terminal") +
      `<section id="normalShell" style="background:#09111e;color:#dce7fa;border:1px solid #283951;border-radius:14px;overflow:auto;max-height:76dvh">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:12px;background:#111e30;border-bottom:1px solid #283951">
          <strong role="status" id="shellState" style="margin-right:auto;color:#ffd080">● Connecting</strong>
          ${btn("Clear","shellClear")}${btn("Reconnect","shellRetry")}
          <button class="btn primary" id="shellShare" type="button" disabled>Start SSHX</button>
        </div>
        <div id="shellViewport" style="overflow:auto;padding:14px 0;outline:none">
          <div id="normalTerm" style="margin:auto"></div>
        </div>
        <div style="padding:10px 14px;border-top:1px solid #283951;color:#adc1dc;font-size:13px">
          80 × 24 &nbsp; · &nbsp; Run SSHX at a shell prompt. Ctrl+C stops sharing.
          <a href="https://sshx.io/" target="_blank" rel="noopener noreferrer" style="color:#83ccff">Install SSHX</a>
        </div>
      </section>`, "wide",
    );
    const el = $("#normalTerm"), view = $("#shellViewport");
    const state = $("#shellState"), share = $("#shellShare"), retry = $("#shellRetry");
    const t = new Terminal({
      cols: 80, rows: 24, fontSize: 14, lineHeight: 1.22,
      fontFamily: 'Consolas, "Liberation Mono", monospace',
      cursorBlink: true, scrollback: 5000,
      theme: { background: "#09111e", foreground: "#dce7fa", cursor: "#65edd2",
        selectionBackground: "#355581", green: "#67e4af", blue: "#81baff", red: "#ff858f" },
    });
    t.open(el);
    // Match the agent's fixed PTY geometry. Scroll on very narrow screens.
    function fit() {
      const available = view.clientWidth - 28;
      if (available <= 0) return;
      let size = 16;
      t.options.fontSize = size;
      const width = () => el.querySelector(".xterm-screen").offsetWidth + 18;
      while (width() > available && size > 11) t.options.fontSize = --size;
      el.style.width = width() + "px";
    }
    let lastWidth;
    const observer = new ResizeObserver(() => {
      if (lastWidth === view.clientWidth) return;
      lastWidth = view.clientWidth;
      fit();
    });
    observer.observe(view);
    fit();
    let ws;
    function connect() {
      retry.disabled = share.disabled = true;
      state.textContent = "● Connecting";
      state.style.color = "#ffd080";
      const socket = ws = new WebSocket(
        (location.protocol === "https:" ? "wss://" : "ws://") +
        location.host + "/ws/normal/" + type + "/" + id);
      socket.binaryType = "arraybuffer";
      socket.onmessage = e => t.write(new Uint8Array(e.data));
      socket.onopen = () => {
        state.textContent = "● Connected";
        state.style.color = "#67e4af";
        share.disabled = false;
        t.focus();
      };
      socket.onclose = () => {
        state.textContent = "● Disconnected";
        state.style.color = "#ff858f";
        share.disabled = true;
        retry.disabled = false;
      };
    }
    retry.onclick = () => { t.reset(); connect(); };
    $("#shellClear").onclick = () => { t.clear(); t.focus(); };
    share.onclick = () => {
      if (!window.confirm("Start SSHX at the current shell prompt? Anyone with the link can control this " +
        (host ? "host as root" : "container") + ". Only continue at an empty prompt.")) return;
      if (ws.readyState === 1) {
        ws.send("if command -v sshx >/dev/null 2>&1; then sshx; else echo 'Install SSHX using the link below first.'; fi\r");
        t.focus();
      }
    };
    t.onData(d => { if (ws.readyState === 1) ws.send(d); });
    window._activeConsoleCleanup = () => {
      observer.disconnect();
      ws.onmessage = ws.onopen = ws.onclose = null;
      ws.close();
      t.dispose();
    };
    connect();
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
      '<a class="btn ghost" href="/admin/create-vps?normal=0">Normal Node · LXD</a></div><div id="deployPanel"></div>';
    const box = $("#deployPanel");
    if (hasPve && mode === null) return pve(box, target);
    const d = await api("/admin/servers/normal");
    const template = d.templates.find(
      (x) => x.id === Number(query.get("template")),
    );
    const spec = template ? JSON.parse(template.lxd) : {};
    const sel = template?.node_id || Number(mode);
    box.innerHTML = `<section class="panel"><h2>Deploy Linux container</h2><p>Automatic placement uses available capacity on nodes with the selected image.</p><form id="normalDeploy">
 <div class="form-grid">${choice("nodeId", "Normal Node", opt(0, "Automatic") + d.nodes.map((n) => opt(n.id, n.name + (n.maintenance ? " · maintenance" : n.online ? "" : " · offline"), n.id === sel)).join(""))}${choice("image", "Operating system", "")}${field("name", "Hostname or template name", "", "text", "minlength=2 maxlength=63")}${choice("userId", "Panel owner", options(d.users))}</div>
 ${limits(spec)}${startup(spec.startup)}<div class="form-grid">${field("username", "Linux username", "root")}${pwd()}${field("days", "Duration in days · 0 for lifetime", 0, "number", "min=0")}<div class="field"><label>Or set expiry date</label><input name="expiresAt" type="datetime-local"></div></div>
 ${renew(false)}<label><input type="checkbox" id="templateOnly" style="width:auto"> Template only · ignore current capacity</label><p id="osAvailability" role="status"></p><div class="actions">${submit("Create VPS")}<button class="btn ghost" type="submit" formnovalidate id="saveNormal">Save specs as template</button></div><p class="small muted">Templates save the image, resources and startup policy. Edit or deploy saved specs from Templates.</p></form></section>`;
    const f = $("#normalDeploy");
    const image = f.elements.image;
    const status = f.querySelector("#osAvailability");
    const create = f.querySelector("button[type=submit]");
    const save = f.querySelector("#saveNormal");
    const templateOnly = f.querySelector("#templateOnly");
    templateOnly.onchange = () => schedule();
    let version = 0, timer, submitting = false, preferred = spec.image || "";
    image.onchange = () => { preferred = image.value; };
    function buttons() {
      create.disabled = templateOnly.checked || submitting || !image.value || image.disabled;
      save.disabled = submitting || !image.value || image.disabled;
    }
    function schedule(delay = 0) {
      clearTimeout(timer);
      const ticket = ++version;
      if (!f.isConnected || submitting) return;
      if (delay !== 15000) {
        image.disabled = true;
        image.innerHTML = opt("", "Checking availability…");
        buttons();
      }
      timer = setTimeout(async () => {
        if (!f.isConnected || submitting) return;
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
      box.innerHTML = `<form class="panel" id="nReinstall"><h3>Reinstall Linux</h3><p>This permanently erases container data. Back up important files first.</p>${choice("image", "Image", images.map((x) => opt(x, x, x === d.image)).join(""))}${pwd()}${submit("Erase and reinstall")}</form>`;
      bind($("#nReinstall"), async (b, button) => {
        if (confirm("Erase all container files and reinstall?")) {
          await tracked(url + "reinstall", b, button);
          location.reload();
        }
      });
      return;
    }
    const users = admin ? (await api("/admin/servers/normal")).users : [];
    box.innerHTML = `<div class="panel"><h3>${esc(d.image)} · ${esc(d.username)}</h3><form id="nPassword">${pwd()}${submit("Change password")}</form>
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
  return { add, edit, details, deploy, shell, manage, templates };
})();
