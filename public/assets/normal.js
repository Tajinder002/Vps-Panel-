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
  function command(result) {
    const url = location.origin;
    const cmd = `curl -fsS '${url}/normal/install' | bash -s -- '${url}' '${result.secret}'`;
    showModal(
      heading("Connect Normal Node") +
        (location.protocol === "https:"
          ? `<p>Run once as root on your Linux host within 30 minutes. This installs a root service and gives panel admins a host terminal. Keep this command private.</p><textarea readonly style="width:100%;height:120px">${esc(cmd)}</textarea><button class="btn primary" data-copy="${esc(cmd)}">Copy command</button>`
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
  async function details(c, n) {
    c.innerHTML = `<div class="page-head"><div><h1>${esc(n.name)}</h1><p>Normal Node · LXD · ${esc(n.location || "Location unset")}</p></div><div class="actions">${btn("Edit", "normalEdit")}${btn("New installation command", "normalKey")}${btn("Host terminal", "normalShell")}<a class="btn primary" href="/admin/create-vps?normal=${n.id}">Create VPS</a></div></div><section class="panel" id="normalStats">Connecting…</section>`;
    $("#normalEdit").onclick = () => edit(n);
    $("#normalShell").onclick = () => shell("node", n.id);
    $("#normalKey").onclick = async () => {
      if (confirm("Disconnect the existing agent and revoke its key?"))
        try {
          command(await post("/admin/nodes/" + n.id + "/enroll", {}));
        } catch (e) {
          toast(e.message, "error");
        }
    };
    const box = $("#normalStats");
    async function update() {
      if (!box.isConnected) return;
      try {
        const a = await api("/admin/nodes/" + n.id + "/details"),
          h = a.host;
        box.innerHTML = h
          ? `<h3>Online · ${a.items.length} containers · ${a.images.length} images</h3><div class="k2-stats-row">${[
              ["CPU", (h.cpu * 100).toFixed(1) + "% of " + h.cpus + " cores"],
              ["RAM", formatBytes(h.mem) + " / " + formatBytes(h.maxmem)],
              ["Storage", formatBytes(h.disk) + " / " + formatBytes(h.maxdisk)],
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
    showModal(
      heading(type === "node" ? "Host terminal · root" : "Container terminal") +
        '<div id="normalTerm" style="overflow:auto;background:#10131a"></div>',
      "wide",
    );
    const t = new Terminal({
      cols: 80,
      rows: 24,
      fontSize: 13,
      theme: { background: "#10131a" },
    });
    t.open($("#normalTerm"));
    const ws = new WebSocket(
      (location.protocol === "https:" ? "wss://" : "ws://") +
        location.host +
        "/ws/normal/" +
        type +
        "/" +
        id,
    );
    ws.binaryType = "arraybuffer";
    ws.onmessage = (e) => t.write(new Uint8Array(e.data));
    ws.onopen = () => t.focus();
    ws.onclose = () =>
      t.writeln("\r\nSession closed. Check node and server status.");
    t.onData((d) => {
      if (ws.readyState === 1) ws.send(d);
    });
    window._activeConsoleCleanup = () => {
      ws.close();
      t.dispose();
    };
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
 <div class="form-grid">${choice("nodeId", "Normal Node", opt(0, "Automatic") + d.nodes.map((n) => opt(n.id, n.name + (n.online ? "" : " · offline"), n.id === sel)).join(""))}${choice("image", "Operating system", "")}${field("name", "Hostname or template name", "", "text", "minlength=2 maxlength=63")}${choice("userId", "Panel owner", options(d.users))}</div>
 ${limits(spec)}<div class="form-grid">${field("username", "Linux username", "root")}${pwd()}${field("days", "Duration in days · 0 for lifetime", 0, "number", "min=0")}<div class="field"><label>Or set expiry date</label><input name="expiresAt" type="datetime-local"></div></div>
 ${renew(false)}<div class="actions">${submit("Create VPS")}<button class="btn ghost" type="submit" formnovalidate id="saveNormal">Save specs as template</button></div><p class="small muted">Templates save image and resources only. Edit or deploy saved specs from Templates.</p></form></section>`;
    const f = $("#normalDeploy");
    function fill() {
      const selected = Number(f.elements.nodeId.value);
      const list = [
        ...new Set(
          d.nodes
            .filter((n) => !selected || n.id === selected)
            .flatMap((n) => n.images),
        ),
      ].sort();
      f.elements.image.innerHTML = list.length
        ? list.map((x) => opt(x, x, x === spec.image)).join("")
        : opt("", "Waiting for image list · refresh after agent sync");
    }
    f.elements.nodeId.onchange = fill;
    fill();
    bind(f, async (b, button) => {
      b.autoRenew = !!b.autoRenew;
      b.saveTemplate = button.id === "saveNormal";
      if (b.expiresAt) b.expiresAt = new Date(b.expiresAt).toISOString();
      const r = await post("/admin/servers/normal", b);
      location.href = b.saveTemplate ? "/admin/templates" : "/servers/" + r.id;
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
      bind($("#nReinstall"), async (b) => {
        if (confirm("Erase all container files and reinstall?")) {
          await post(url + "reinstall", b);
          location.reload();
        }
      });
      return;
    }
    const users = admin ? (await api("/admin/servers/normal")).users : [];
    box.innerHTML = `<div class="panel"><h3>${esc(d.image)} · ${esc(d.username)}</h3><form id="nPassword">${pwd()}${submit("Change password")}</form>
 ${
   admin
     ? `<hr><form id="nEdit"><h3>Resource limits</h3><p>Saving restarts a running container. Disk size can only increase.</p>${limits(d)}${renew(autoRenew)}${submit("Apply limits")}</form>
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
