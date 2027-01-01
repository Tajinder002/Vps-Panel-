const crypto = require("crypto"),
  fs = require("fs"),
  WS = require("ws");
const vm = require("./vm");
const osType = image => image.startsWith("iso:") ? "iso" : image.replace(/^vm:/,"").split(":")[1].split("/")[0];
const token = () => crypto.randomBytes(32).toString("hex");
const hash = (x) => crypto.createHash("sha256").update(x).digest("hex");
function check(ok, message = "Invalid request", status = 400) {
  if (!ok) throw Object.assign(new Error(message), { status });
}
function num(x, min = 0, max = 10000000) {
  x = Number(x);
  check(
    Number.isSafeInteger(x) && x >= min && x <= max,
    "Expected a number between " + min + " and " + max,
  );
  return x;
}
function neofetchHost(value) {
  check(typeof value === "string" && /^[A-Za-z0-9 ._-]{0,48}$/.test(value),
    "Use up to 48 letters, numbers, spaces, dots, dashes or underscores for Neofetch Host");
  return value.trim();
}
function startup(value = "restore") {
  check(["restore", "off"].includes(value), "Invalid startup policy");
  return value;
}
const limits = (b) => ({
  cores: num(b.cores, 1, 4096),
  memory: num(b.memory, 128),
  disk: num(b.disk, 1),
  swap: num(b.swap || 0),
  rate: num(b.rate || 0),
});
function password(p) {
  check(
    typeof p === "string" && /^[^:\r\n\0]{10,128}$/.test(p),
    "Password needs 10–128 characters without colons or line breaks",
  );
  return p;
}
const wrap = (f) => (req, res, next) =>
  Promise.resolve()
    .then(() => f(req, res, next))
    .catch(next);
module.exports = function ({
  app,
  server,
  db,
  admin,
  owned,
  audit,
  online,
  offline,
  expiry,
  session,
  origin,
  notify,
}) {
  const all = (q, ...a) => db.prepare(q).all(...a),
    get = (q, ...a) => db.prepare(q).get(...a),
    run = (q, ...a) => db.prepare(q).run(...a);
  for (const [table, key, def] of [
    ["nodes","allow_vm","INTEGER NOT NULL DEFAULT 1"],
    ["nodes","allow_lxc","INTEGER NOT NULL DEFAULT 1"],
    ["nodes", "kind", "TEXT DEFAULT 'pve'"],
    ["nodes", "maintenance", "INTEGER NOT NULL DEFAULT 0"],
    ["nodes", "caps", "TEXT DEFAULT '{}'"],
    ["servers", "lxd", "TEXT DEFAULT NULL"],
    ["vm_templates", "lxd", "TEXT DEFAULT NULL"],
  ]) {
    if (!all("PRAGMA table_info(" + table + ")").some((c) => c.name === key))
      db.exec("ALTER TABLE " + table + " ADD COLUMN " + key + " " + def);
  }
  db.exec(
    "CREATE TABLE IF NOT EXISTS normal_keys(node INTEGER PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,digest TEXT UNIQUE,until_ms INTEGER);CREATE UNIQUE INDEX IF NOT EXISTS normal_server ON servers(node_id,vmid) WHERE lxd IS NOT NULL",
  );
  db.exec("CREATE TABLE IF NOT EXISTS normal_vm_log(server INTEGER REFERENCES servers(id) ON DELETE CASCADE,action TEXT,created TEXT DEFAULT CURRENT_TIMESTAMP)");
  const agentChecksum = hash(fs.readFileSync(__dirname + "/agent.py"));
  const peers = new Map(),
    history = new Map(),
    terms = new Map(),
    busy = new Set();
  const node = (id) =>
    get("SELECT * FROM nodes WHERE kind='normal' AND id=?", id);
  const active = (id) => peers.get(id)?.snapshot;
  const send = (w, p) => {
    if (w.readyState === 1) w.send(JSON.stringify(p));
  };
  db.exec(`CREATE TABLE IF NOT EXISTS normal_operations(
    key TEXT PRIMARY KEY, node INTEGER, actor INTEGER, operation TEXT,
    vmid INTEGER, payload TEXT, started INTEGER, result TEXT);
    CREATE UNIQUE INDEX IF NOT EXISTS normal_running ON normal_operations(node)
      WHERE result IS NULL`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS normal_pending_owner BEFORE DELETE ON users
    WHEN EXISTS(SELECT 1 FROM normal_operations WHERE result IS NULL
      AND operation='create' AND json_extract(payload,'$.user')=OLD.id)
    BEGIN SELECT RAISE(ABORT,'VPS creation in progress for this user'); END`);
  const stages = new Map();
  const progress = new (require("node:events").EventEmitter)();
  const labels = {image:"Checking image",init:"Creating instance",configure:"Applying limits and network",start:"Starting instance",credentials:"Configuring login",neofetch:"Installing and configuring Neofetch"};
  const pools = require("./ip-pool")({app,admin,db,active,call,wrap,check,audit});
  const pending = id => get("SELECT key,operation,vmid,started FROM normal_operations WHERE node=? AND result IS NULL", id);
  function dispatch(r,s,n,operation,data,payload) {
    const w = peers.get(n.id);
    check(w?.readyState === 1 && w.snapshot?.host.protocol >= 2,
      "Update the Normal Node agent before creating or reinstalling a VPS",409);
    if (payload.spec?.kind==="vm") check(w.snapshot.host.protocol>=7,"KVM requires the v7 agent",409);
    if (payload.spec?.neofetchHost)
      check(w.snapshot.host.protocol >= 6, "Update the Normal Node agent to v6 to use Neofetch branding.",409);
    const key = token();
    db.transaction(() => {
      if (operation === "create" && r.body.poolTemplateId) {
        const template=get("SELECT lxd FROM vm_templates WHERE id=? AND lxd IS NOT NULL",num(r.body.poolTemplateId,1));
        check(template && (JSON.parse(template.lxd).kind==="vm")===(payload.spec.kind==="vm"),"Template type mismatch");
        pools.reserve(r.body.poolTemplateId,r.body.poolIpId,n.id,data.vmid,payload.spec);
        if (payload.spec.ipv4) data.ipv4 = payload.spec.ipv4;
      }
      if (payload.spec?.ipv4) pools.requireAgent(n.id);
      // Only non-secret deployment metadata is persisted.
      run("INSERT INTO normal_operations VALUES(?,?,?,?,?,?,?,NULL)",
        key,n.id,r.user.id,operation,data.vmid,JSON.stringify(payload),Date.now());
    })();
    send(w,{key,op:operation,data,tracked:true});
    if(operation==="create" && typeof r.body.discordReview==="string")
      progress.emit("begin",r.body.discordReview,r.user.id,key);
    s.status(202).json({job:key});
  }
  const finish = db.transaction((nodeId,m) => {
    const job = get("SELECT * FROM normal_operations WHERE node=? AND key=?",nodeId,m.key);
    if (!job || job.result) return;
    if (job.operation === "images") {
      const {action,target} = JSON.parse(job.payload);
      const result = m.error ? {error:String(m.error).slice(0,400)} : {ok:true};
      run("UPDATE normal_operations SET result=?,payload=NULL WHERE key=?",JSON.stringify(result),m.key);
      audit(get("SELECT id FROM users WHERE id=?",job.actor)?.id,
        "normal_images_"+action+(m.error?"_failed":""),nodeId+" "+target,null);
      return;
    }
    const {spec,user,exp,renew,serverId} = JSON.parse(job.payload);
    const {image,name} = spec;
    let id = serverId;
    if (!m.error) {
      if (spec.kind==="vm") {
        spec.loginPending=!!m.result?.loginPending;
        spec.networkPending=!!m.result?.networkPending;
      }
      spec.neofetchPending = !!m.result?.neofetchPending;
      if (job.operation === "create") {
        id = run(
          "INSERT INTO servers(user_id,node_id,vmid,type,pve_node,name,lxd,os_type,os_label,provision_mode,duration_days,expires_at,auto_renew) VALUES(?,?,?,?,'lxd',?,?,?,?,'lxd',?,?,?)",
          user,nodeId,job.vmid,spec.kind==='vm'?'qemu':'lxc',name,JSON.stringify(spec),osType(image),
          image,exp.duration_days,exp.expires_at,renew).lastInsertRowid;
      } else {
        check(run("UPDATE servers SET lxd=?,os_label=?,os_type=? WHERE id=? AND node_id=? AND vmid=?",
          JSON.stringify(spec),image,osType(image),id,nodeId,job.vmid).changes);
      }
    }
    if (job.operation === "create") pools.finish(spec,job.vmid,id);
    const result = m.error ? {error:String(m.error).slice(0,400)} : {ok:true,id,nodeId,vmid:job.vmid};
    run("UPDATE normal_operations SET result=?,payload=NULL WHERE key=?",JSON.stringify(result),m.key);
    audit(get("SELECT id FROM users WHERE id=?",job.actor)?.id,
      "normal_"+job.operation+(m.error?"_failed":""),String(id || job.vmid),null);
    return m.error ? null : {id, op:job.operation};
  });
  app.get("/api/normal/jobs/:key", wrap((r,s)=>{
    const job = get("SELECT actor,started,result FROM normal_operations WHERE key=?",r.params.key);
    check(job && (job.actor === r.user.id || r.user.role === "admin"),"Unknown operation",404);
    s.json(job.result ? JSON.parse(job.result) : {pending:true,started:job.started,stage:stages.get(r.params.key)});
  }));
  function call(id, op, data = {}) {
    const w = peers.get(id);
    check(
      active(id) && node(id)?.enabled,
      "Normal Node offline or disabled",
      409,
    );
    const key = token();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () =>
          done({ error: "Agent timeout. Check node state before retrying." }),
        ["restore","backup","recover","migrate","vm-install"].includes(op) ? 2100000 : op === "images" ? 1100000 : 360000,
      );
      function done(m) {
        clearTimeout(timer);
        w.jobs.delete(key);
        if (m.error)
          reject(
            Object.assign(new Error(String(m.error).slice(0, 400)), {
              status: 409,
            }),
          );
        else resolve(m.result);
      }
      w.jobs.set(key, done);
      send(w, { key, op, data });
    });
  }
  const agent = new WS.Server({ noServer: true, maxPayload: 4194304 }),
    terminal = new WS.Server({ noServer: true, maxPayload: 65536 });
  app.get("/normal/:asset", (r, s, next) => {
    const file = { install: "install.sh", agent: "agent.py" }[r.params.asset];
    if (typeof file !== "string") return next();
    s.type("text/plain").send(fs.readFileSync(__dirname + "/" + file, "utf8"));
  });
  server.on("upgrade", (r, s, h) => {
    if (r.url === "/ws/normal-agent") {
      const auth = r.headers.authorization || "";
      const k = get(
        "SELECT * FROM normal_keys WHERE digest=?",
        hash(auth.replace(/^Bearer /, "")),
      );
      if (
        !k ||
        !node(k.node)?.enabled ||
        (k.until_ms && k.until_ms < Date.now())
      )
        return s.destroy();
      agent.handleUpgrade(r, s, h, (w) => {
        const id = k.node,
          n = node(id);
        if (k.until_ms) {
          const secret = token();
          const changed = run(
            "UPDATE normal_keys SET digest=?,until_ms=0 WHERE node=? AND digest=?",
            hash(secret),
            id,
            k.digest,
          );
          if (!changed.changes) return w.terminate();
          send(w, { secret });
        }
        peers.get(id)?.terminate();
        peers.set(id, w);
        w.jobs = new Map();
        w.seen = Date.now();
        w.on("error", () => w.terminate());
        w.on("close", () => {
          for (const done of w.jobs.values())
            done({ error: "Agent disconnected" });
          for (const t of terms.values()) if (t.agent === w) t.close();
          if (peers.get(id) === w) {
            peers.delete(id);
            if (node(id)?.enabled) offline(n, "offline", "Agent disconnected");
          }
        });
        w.on("message", (raw) => {
          try {
            const m = JSON.parse(raw);
            if (peers.get(id) !== w) return;
            if (m.term) {
              const t = terms.get(m.term);
              if (t?.agent === w) {
                if (m.end || t.bufferedAmount>8*2**20) t.close();
                else if (t.readyState === 1)
                  t.send(Buffer.from(m.output, "base64"));
              }
              return;
            }
            if (m.progress) {
              if (pending(id)?.key===m.progress && Object.hasOwn(labels,m.stage)) {
                stages.set(m.progress,labels[m.stage]);
                progress.emit("stage",m.progress,labels[m.stage]);
              }
              return;
            }
            if (m.key) {
              if (w.jobs.has(m.key)) return w.jobs.get(m.key)(m);
              const wasPending=pending(id)?.key===m.key;
              const result = finish(id,m);
              if(wasPending) {
                stages.delete(m.key);
                progress.emit("end",m.key,result?.id);
              }
              send(w,{ack:m.key});
              if (result) notify(result.id,result.op);
              return;
            }
            if (!Array.isArray(m.items) || !Array.isArray(m.images) || !m.host)
              return w.terminate();
            const now = Date.now();
            w.seen = now;
            if (!w.snapshot) {
              online(n);
              const job = pending(id);
              if (job && m.host.protocol >= 2) send(w,{probe:job.key});
            }
            const clean = (x) =>
              Object.fromEntries(
                [
                  "cpu",
                  "cpus",
                  "mem",
                  "maxmem",
                  "disk",
                  "maxdisk",
                  "uptime",
                  "netin",
                  "netout",
                  "diskread",
                  "diskwrite",
                  "hostTotal","hostFree","protocol",
                  "freeDisk",
                  "freeRam",
                ].map((k) => [k, Math.max(0, Number(x[k]) || 0)]),
              );
            const items = m.items.map((x) => ({
              ...clean(x),
              vmid: num(x.vmid, 1, 2147483647),
              status: x.status === "running" ? "running" : "stopped",
              node: "lxd",
              type: x.kind==="vm" ? "qemu" : "lxc",
              addresses: Array.isArray(x.addresses) ? x.addresses.filter(v=>require("node:net").isIP(v)).slice(0,16) : [],
            }));
            w.snapshot = {
              vmImages:m.images.filter(i=>typeof i==="string" && /^vm:(images|ubuntu|canonical|local):[a-zA-Z0-9._/-]+$/.test(i)),
              imageStatus:{
                scanning:m.imageStatus?.scanning===true,
                failed:["ubuntu","images","canonical","local"].filter(key=>
                  Array.isArray(m.imageStatus?.failed) && m.imageStatus.failed.includes(key)),
              },
              host: { ...clean(m.host), vm:vm.normalize(m.host.vm), pool:String(m.host.pool || ""), node: "lxd", status: "online" },
              items,
              images: m.images.filter(
                (i) =>
                  typeof i === "string" &&
                  /^(images|ubuntu):[a-zA-Z0-9._/-]+$/.test(i),
              ),
            };
            for (const x of items) {
              const key = id + ":" + x.vmid,
                a = history.get(key) || [];
              a.push({ ...x, time: Math.floor(now / 1000) });
              if (a.length > 720) a.shift();
              history.set(key, a);
            }
            const assigned = all(
              "SELECT vmid,is_suspended,lxd FROM servers WHERE node_id=? AND lxd IS NOT NULL",
              id,
            );
            const locked = assigned.filter(x => x.is_suspended).map(x => x.vmid);
            // Older agents omit boot. Only reconcile assigned, managed containers.
            const reported = new Map(m.items.map(x => [Number(x.vmid), x.boot]));
            const bootPolicies = [];
            if (!busy.has(id)) {
              for (const row of assigned) {
                const actual = reported.get(row.vmid);
                if (typeof actual !== "string") continue;
                const off = row.is_suspended || JSON.parse(row.lxd).startup === "off";
                const boot = off ? "false" : "restore";
                if (actual !== boot) bootPolicies.push({vmid: row.vmid, boot});
              }
            }
            if (bootPolicies.length) send(w, {bootPolicies});
            if (locked.length) send(w, { locked });
          } catch {
            w.terminate();
          }
        });
      });
      return;
    }
    const match = /^\/ws\/normal\/(node|server|serial|vga)\/(\d+)(?:\/([a-f0-9]{32}))?$/.exec(r.url);
    if (!match) return;
    if ((match[1]==="vga")!==!!match[3]) return s.destroy();
    if (!r.headers.origin || !origin(r.headers.origin, r)) return s.destroy();
    session(r, {}, () => {
      const sid = r.sessionID,
        uid = r.session?.user?.id;
      function target() {
        const user = get(
          "SELECT * FROM users WHERE active=1 AND id=?",
          uid || 0,
        );
        check(
          user &&
            Number(user.session_version || 1) ===
              Number(r.session.user.sv || 1),
        );
        if (match[1] === "node") {
          check(user.role === "admin");
          return { id: Number(match[2]), vmid: 0 };
        }
        const row = owned({ user }, Number(match[2]));
        check(
          row.lxd &&
            !row.is_suspended &&
            !get(
              "SELECT 1 FROM servers WHERE id=? AND expires_at<=?",
              row.id,
              new Date().toISOString(),
            ),
        );
        if (["vga","serial"].includes(match[1]))
          check(row.type==="qemu" && active(row.node_id)?.host.protocol>=7);
        return { id: row.node_id, vmid: row.vmid };
      }
      try {
        const { id, vmid } = target(),
          w = peers.get(id);
        check(active(id) && node(id)?.enabled);
        if (vmid) check(!busy.has(id));
        terminal.handleUpgrade(r, s, h, (t) => {
          const term = token();
          terms.set(term, t);
          t.agent = w;
          t.node=id; t.guest=vmid;
          audit(uid, "normal_terminal", id + ":" + vmid, r);
          const owner = vmid ? get(`SELECT u.username FROM servers s JOIN users u ON u.id=s.user_id
            WHERE s.node_id=? AND s.vmid=? AND s.lxd IS NOT NULL`,id,vmid)?.username : undefined;
          send(w,{term,vmid,open:true,owner,serial:match[1]==="serial",
            graphics:match[3] ? hash(sid+":"+vmid+":"+match[3]) : undefined});
          const timer = setInterval(
            () =>
              r.sessionStore.get(sid, (err, v) => {
                try {
                  check(
                    !err &&
                      v?.user?.id === uid &&
                      target().id === id &&
                      node(id)?.enabled,
                  );
                } catch {
                  t.close();
                }
              }),
            3000,
          );
          t.on("error", () => t.terminate());
          t.on("message", (data) =>
            send(w, { term, input: data.toString("base64") }),
          );
          t.on("close", () => {
            clearInterval(timer);
            terms.delete(term);
            send(w, { term, end: true });
          });
        });
      } catch {
        s.destroy();
      }
    });
  });
  setInterval(() => {
    for (const w of peers.values())
      if (Date.now() - w.seen > 45000) w.terminate();
  }, 5000).unref();
  function enroll(id) {
    const secret = token();
    run(
      "INSERT OR REPLACE INTO normal_keys VALUES(?,?,?)",
      id,
      hash(secret),
      Date.now() + 1800000,
    );
    peers.get(id)?.terminate();
    return { id, secret };
  }
  vm.mount({app,admin,call,active,lock,capacity,node,get,run,all,wrap,check,num,audit,terms,notify});
  const base = "/api/admin/nodes";
  app.post(
    base + "/normal",
    admin,
    wrap((r, s) => {
      const b = r.body;
      check(
        /^[\w .-]{1,60}$/.test(b.name) &&
          !get("SELECT id FROM nodes WHERE lower(name)=lower(?)", b.name),
        "Invalid or duplicate name",
      );
      const id = run(
        "INSERT INTO nodes(name,host,port,token_id,token_secret_enc,kind,location,country_code,caps,muted) VALUES(?,'normal.invalid',0,'LXD','','normal',?,?,?,?)",
        b.name,
        b.location || "",
        b.countryCode || b.country_code || "",
        JSON.stringify(caps(b)),
        Number(b.muted === true),
      ).lastInsertRowid;
      audit(r.user.id, "normal_add", String(id), r);
      s.json(enroll(id));
    }),
  );
  function caps(b) {
    return {
      cores: num(b.cores || 0),
      memory: num(b.memory || 0),
      disk: num(b.disk || 0),
    };
  }
  app.use(
    base + "/:id",
    admin,
    wrap(async (r, s, next) => {
      const n = node(Number(r.params.id));
      if (!n) return next();
      if (r.method === "DELETE") {
        check(!busy.has(n.id) && !pending(n.id), "Node busy");
        check(
          !get("SELECT id FROM servers WHERE node_id=?", n.id),
          "Delete or move assigned servers first",
        );
        peers.get(n.id)?.terminate();
        return next();
      }
      if (r.path === "/maintenance" && r.method === "POST") {
        const value = r.body.maintenance;
        check(typeof value === "boolean","Choose maintenance on or off");
        run("UPDATE nodes SET maintenance=? WHERE id=?",Number(value),n.id);
        audit(r.user.id,"normal_maintenance",n.id+" "+(value?"on":"off"),r);
        return s.json({maintenance:value});
      }
      if (r.path === "/images" && r.method === "POST") {
        const a = active(n.id);
        check(a, "Agent offline", 409);
        check(a.host.protocol >= 3, "Update the node agent to manage images",409);
        const {action,image,fingerprint} = r.body;
        check(["list","refresh","download","remove"].includes(action),"Invalid image action");
        if (action==="download") check(a.images.includes(image)||a.vmImages.includes(image),"Refresh the catalog and select an available image",409);
        if (action==="remove") check(typeof fingerprint === "string" && /^[a-f0-9]{64}$/.test(fingerprint),"Invalid fingerprint");
        if(action==="list") {
          return s.json(await call(n.id,"images",{vmid:0,action}));
        }
        return lock(n.id,async ()=>{
          dispatch(r,s,n,"images",{vmid:0,action,image,fingerprint},{action,target:image || fingerprint || ""});
        });
      }
      if (r.path === "/enroll" && r.method === "POST") {
        audit(r.user.id, "normal_rotate", String(n.id), r);
        return s.json(enroll(n.id));
      }
      if (r.path === "/test" && r.method === "POST") {
        check(active(n.id), "Agent offline", 409);
        return s.json({ ok: true, message: "LXD agent online" });
      }
      if (r.path === "/details" && r.method === "GET")
        return s.json({
          ...active(n.id),
          agentChecksum,
          policy:{vm:!!n.allow_vm,lxc:!!n.allow_lxc},viewerReady:vm.viewerReady(),
          maintenance: !!n.maintenance,
          online: !!active(n.id),
          caps: JSON.parse(n.caps),
          job: pending(n.id),
          allocated: all("SELECT lxd FROM servers WHERE node_id=? AND lxd IS NOT NULL",n.id)
            .reduce((sum,x)=>sum+JSON.parse(x.lxd).disk,0),
        });
      if (["PATCH", "PUT"].includes(r.method) && r.path === "/") {
        const b = r.body,
          enabled = Number(b.enabled ?? n.enabled);
        check(
          /^[\w .-]{1,60}$/.test(b.name ?? n.name) && [0, 1].includes(enabled),
        );
        run(
          "UPDATE nodes SET name=?,location=?,country_code=?,muted=?,enabled=?,caps=? WHERE id=?",
          b.name ?? n.name,
          b.location ?? n.location,
          b.countryCode ?? b.country_code ?? n.country_code,
          Number(b.muted ?? n.muted),
          enabled,
          JSON.stringify(caps({ ...JSON.parse(n.caps), ...b })),
          n.id,
        );
        if (!enabled) peers.get(n.id)?.terminate();
        audit(r.user.id, "normal_edit", String(n.id), r);
        return s.json({ ok: true, message: "Node updated" });
      }
      check(false, "Unsupported Normal Node action");
    }),
  );
  function capacity(n,d,omit) {
    const h = active(n.id)?.host;
    if (!n.enabled || !h) return {error:"Node offline or disabled"};
    if (pending(n.id) || (!omit && busy.has(n.id))) return {error:"Node busy with another operation"};
    if (h.protocol < 2) return {error:"Update the Normal Node agent to verify LXD storage"};
    if (!h.maxdisk) return {error:"LXD storage unavailable. Check the default profile and pool"};
    const used = all("SELECT lxd FROM servers WHERE node_id=? AND id!=? AND lxd IS NOT NULL",n.id,omit||0)
      .map(x=>JSON.parse(x.lxd));
    const caps = JSON.parse(n.caps);
    const old = omit ? JSON.parse(get("SELECT lxd FROM servers WHERE id=?",omit).lxd) : {};
    const errors = [];
    let score = 1;
    for (const [key,label,total,free] of [
      ["disk","Disk (GiB)",h.maxdisk/2**30,h.freeDisk/2**30],
      ["memory","RAM (MiB)",h.maxmem/2**20,h.freeRam/2**20],
      ["cores","CPU cores",h.cpus,h.cpus]
    ]) {
      const limit = Math.min(caps[key] || total,total);
      const left = limit - used.reduce((sum,x)=>sum+x[key],0);
      const available = Math.max(0,Math.floor(Math.min(left,free+(old[key]||0))));
      if (available < d[key]) errors.push(label+" requested "+d[key]+", available "+available);
      score = Math.min(score,(left-d[key])/Math.max(1,limit));
    }
    return {score,error:errors.join(". ")};
  }
  async function lock(id, fn) {
    check(!busy.has(id) && !pending(id), "Node busy, retry shortly", 409);
    busy.add(id);
    try {
      return await fn();
    } finally {
      busy.delete(id);
    }
  }
  const create = "/api/admin/servers/normal";
  const vmCatalog = agent => agent ? [...agent.vmImages,...agent.host.vm.isos.map(x=>"iso:"+x)] : [];
  function emptyCatalog(agent) {
    if (agent.host.protocol<8) return "No VM images reported. Update the node agent to v8 under Nodes → View Details";
    if (agent.imageStatus.scanning) return "Scanning VM images. This list updates automatically";
    const failed=agent.imageStatus.failed;
    if (failed.length) return "Image lookup failed for "+failed.join(", ")+". Check node DNS and HTTPS access, then refresh";
    return "No VM images for "+(agent.host.vm.arch||"this architecture")+". Refresh the catalog, import an LXD VM image or upload an ISO under Nodes";
  }
  // Preview and creation share the same eligibility checks.
  function deploymentChoices(b,d,image) {
    const selected = num(b.nodeId || 0);
    return all("SELECT * FROM nodes WHERE kind='normal' AND enabled=1")
      .filter(n=>!selected || n.id === selected)
      .map(n=>{
        if (n.maintenance && !b.saveTemplate) return {n,error:"Maintenance mode. New deployments paused"};
        const agent = active(n.id);
        const isVM=b.kind==="vm", error=vm.unavailable(n,agent,isVM,b);
        if (error) return {n,error};
        const available=isVM ? vmCatalog(agent) : agent.images;
        if (!b.saveTemplate && typeof b.neofetchHost === "string" && b.neofetchHost.trim() && agent.host.protocol < 6)
          return {n,error:"Update agent to v6 or leave Neofetch Host blank"};
        if (!available.length) return {n,error:isVM?emptyCatalog(agent):"No compatible images reported"};
        if (image !== undefined && !available.includes(image))
          return {n,error:"Selected OS unavailable"};
        return {n,images:available,...(b.saveTemplate===true ? {score:0} : capacity(n,d))};
      });
  }
  app.get(create+"/images",admin,wrap((r,s)=>{
    const b = {...r.query,saveTemplate:r.query.template==="1"};
    const choices = deploymentChoices(b,limits(b));
    const images = [...new Set(choices.filter(x=>!x.error).flatMap(x=>x.images))].sort();
    s.set("Cache-Control","no-store").json({
      images,
      // A blocked node can still have images. Only the deployable list above
      // participates in placement, Discord suggestions and actual creation.
      ...(b.kind==="vm" ? {
        preview:images.length ? [] : [...new Set(choices.flatMap(x=>vmCatalog(active(x.n.id))))].sort(),
        refreshNode:choices.length===1 && active(choices[0].n.id) ? choices[0].n.id : null,
        scanning:choices.some(x=>active(x.n.id)?.imageStatus.scanning)
      } : {}),
      reason: images.length ? "" : choices.map(x=>x.n.name+": "+x.error).join(" | ") || "No enabled Normal Node"
    });
  }));
  app.get(create, admin, (r, s) =>
    s.json({
      nodes: all(
        "SELECT id,name,maintenance,allow_vm,allow_lxc FROM nodes WHERE kind='normal' AND enabled=1",
      ).map((n) => ({
        ...n,
        images: active(n.id)?.images || [],
        vm:active(n.id)?.host.vm, vmImages:active(n.id)?.vmImages || [],
        reason:vm.unavailable(n,active(n.id),true),
        online: !!active(n.id),
      })),
      users: all("SELECT id,username FROM users WHERE active=1"),
      templates: all(
        "SELECT id,name,node_id,lxd FROM vm_templates WHERE lxd IS NOT NULL",
      ).map(t => ({...t, ips:pools.list(t.id)})),
    }),
  );
  app.post(
    create,
    admin,
    wrap(async (r, s) => {
      const b = r.body,
        d = {...limits(b), startup: startup(b.startup)},
        image = b.image;
      num(b.nodeId || 0);
      check(typeof b.name === "string");
      check(typeof image === "string" && image.length > 0,"Select an available OS");
      vm.settings(b,d,image,check,num);
      if (b.saveTemplate !== true) {
        const same = all("SELECT payload FROM normal_operations WHERE operation='create' AND result IS NULL")
          .some(x => {
            const p = JSON.parse(x.payload);
            return p.user === Number(b.userId) && p.spec.name.toLowerCase() === b.name.toLowerCase();
          });
        check(!same,"Creation already pending for this owner and hostname",409);
      }
      const choices = deploymentChoices(b,d,image);
      const n = choices.filter(x=>!x.error).sort((a,b)=>b.score-a.score)[0]?.n;
      check(n,choices.map(x=>x.n.name+": "+x.error).join(" | ") || "No enabled Normal Node",409);
      // Older API clients and agents can still provision unbranded guests.
      d.neofetchHost = d.iso ? "" : neofetchHost(b.neofetchHost ?? (active(n.id)?.host.protocol >= 6 ? "VIP Host" : ""));
      const name = b.name;
      check(
        typeof name === "string" &&
          /^[a-zA-Z][a-zA-Z0-9-]{0,61}[a-zA-Z0-9]$/.test(name),
        "Use a hostname of 2–63 letters, digits or hyphens",
      );
      if (b.saveTemplate === true) {
        if (b.updateTemplateId != null) {
          const id = num(b.updateTemplateId, 1);
          const prev=get("SELECT lxd FROM vm_templates WHERE id=? AND lxd IS NOT NULL",id);
          check(prev && (JSON.parse(prev.lxd).kind==="vm")===(d.kind==="vm"),"Cannot change template type");
          check(!pools.list(id).length || !d.network,"IP pools use the default bridge",409);
          check(!pools.list(id).length || get("SELECT node_id FROM vm_templates WHERE id=?",id)?.node_id === n.id,
            "Remove the IP pool before changing nodes",409);
          const result = run(
            "UPDATE vm_templates SET name=?,node_id=?,template_source=?,cores=?,memory=?,swap=?,disk_size=?,lxd=? WHERE id=? AND lxd IS NOT NULL",
            name, n.id, image, d.cores, d.memory, d.swap, d.disk, JSON.stringify({ ...d, image }), id,
          );
          check(result.changes === 1, "Normal Node template not found", 404);
          audit(r.user.id, "normal_template_update", String(id), r);
          return s.json({ id });
        }
        const id = run(
          "INSERT INTO vm_templates(name,type,node_id,template_source,cores,memory,swap,disk_size,lxd) VALUES(?,?,?,?,?,?,?,?,?)",
          name,
          d.kind==="vm"?"qemu":"lxc",
          n.id,
          image,
          d.cores,
          d.memory,
          d.swap,
          d.disk,
          JSON.stringify({ ...d, image }),
        ).lastInsertRowid;
        audit(r.user.id, "normal_template", String(id), r);
        return s.json({ id });
      }
      const user = num(b.userId, 1),
        username = b.username || "root";
      check(
        get("SELECT id FROM users WHERE id=? AND active=1", user) &&
          /^[a-z_][a-z0-9_-]{0,30}$/.test(username),
        "Invalid owner or username",
      );
      const exp = expiry(num(b.days || 0, 0, 36500), b.expiresAt);
      if (b.expiresAt)
        check(
          Date.parse(b.expiresAt) > Date.now(),
          "Choose a valid future date",
        );
      if (b.autoRenew)
        check(exp.duration_days > 0, "Choose an interval of at least one day");
      const vmid = crypto.randomInt(10000000, 99999999),
        spec = { ...d, image, username, name, ports: [] };
      check(!get("SELECT id FROM servers WHERE node_id=? AND name=? COLLATE NOCASE",n.id,name),
        "A server with this name already exists on the node",409);
      if ((d.network || d.ipv4) && b.poolTemplateId)
        check(!pools.list(b.poolTemplateId).length,"Use the default bridge and leave manual IPv4 blank for pool IPs");
      if (d.ipv4) {
        check(!get("SELECT 1 FROM template_ips i JOIN vm_templates t ON t.id=i.template_id WHERE t.node_id=? AND i.ip_address=?",n.id,d.ipv4),
          "Use the template pool to assign this address");
      }
      dispatch(r,s,n,"create",{...spec,vmid,password:d.iso ? undefined : password(b.password)},
        {spec,user,exp,renew:Number(b.autoRenew===true)});
    }),
  );
  app.use(
    ["/api/servers/:id", "/api/admin/servers/:id"],
    wrap(async (r, s, next) => {
      const id = Number(r.params.id);
      if (!get("SELECT id FROM servers WHERE id=? AND lxd IS NOT NULL", id))
        return next();
      const row = owned(r, id),
        n = node(row.node_id),
        spec = JSON.parse(row.lxd),
        vmid = row.vmid,
        isAdmin = r.user.role === "admin";
      const op =
        r.method === "DELETE" && r.path === "/" ? "delete" : r.path.slice(1);
      if (
        [
          "status",
          "config",
          "raw-config",
          "rrd",
          "action",
          "power",
          "renew",
          "suspend",
          "unsuspend",
          "toggle-suspend",
        ].includes(op)
      )
        return next();
      if (op === "normal" && r.method === "GET")
        return s.json({
          spec,
          autoRenew: !!row.auto_renew,
          images:(spec.kind==="vm" ? active(n.id)?.vmImages : active(n.id)?.images) || [],
          listeners:isAdmin && spec.kind==="vm" ? active(n.id)?.host.vm.ips : [],
          addresses:active(n.id)?.items.find(x=>x.vmid===vmid)?.addresses || [],
        });
      check(
        (op === "delete" ? r.method === "DELETE" : r.method === "POST") &&
          [
            "delete",
            "edit",
            "password",
            "neofetch",
            "reinstall",
            "forward",
            "owner",
          ].includes(op),
        "Unsupported LXD action",
      );
      check(
        isAdmin || ["password", "reinstall"].includes(op),
        "Administrator required",
        403,
      );
      check(!row.is_suspended || isAdmin, "Suspended", 403);
      if (spec.kind==="vm" && op!=="owner") {
        check(active(n.id)?.host.protocol>=7,"Connect the v7 agent to manage this VM",409);
        check(!spec.iso || !["password","neofetch"].includes(op),"Use the guest console for ISO installations");
      }
      await lock(n.id, async () => {
        if (op === "delete") {
          check(
            Number(r.body?.confirm_vmid) === vmid,
            "Confirm VMID before deletion",
          );
          await call(n.id, "delete", { vmid });
          run("DELETE FROM servers WHERE id=?", id);
          history.delete(n.id + ":" + vmid);
        } else if (op === "owner") {
          const user = num(r.body.userId, 1);
          check(get("SELECT id FROM users WHERE active=1 AND id=?", user));
          run("UPDATE servers SET user_id=? WHERE id=?", user, id);
        } else {
          let data = { vmid };
          if (op === "neofetch") {
            check(active(n.id)?.host.protocol >= 6, "Bring the node online and update its agent to v6.",409);
            check(active(n.id).items.some(x=>x.vmid===Number(vmid) && x.status==="running"),
              "Start the VPS before updating its Neofetch Host.",409);
            spec.neofetchHost = data.neofetchHost = neofetchHost(r.body.neofetchHost);
            spec.neofetchPending = false;
          }
          if (op === "edit") {
            if (r.body.autoRenew)
              check(row.duration_days > 0, "Renew with a duration first");
            const d = {...limits(r.body), startup: startup(r.body.startup ?? spec.startup)};
            const space = capacity(n,d,id);
            check(!space.error,space.error,409);
            check(d.disk >= spec.disk,"Disk size cannot shrink");
            if (spec.kind==="vm") Object.assign(d,{
              swap:0,readRate:num(r.body.readRate??spec.readRate,0,100000),
              writeRate:num(r.body.writeRate??spec.writeRate,0,100000)
            });
            if (spec.kind==="vm") check(d.memory>=512,"Choose at least 512 MiB");
            Object.assign(spec, d);
            if (spec.kind==="vm") Object.assign(data,{...spec,iso:"",drivers:""});
            Object.assign(data, d);
            if (row.is_suspended) data.startup = "off";
          }
          if (op === "forward") {
            const used=new Set(all("SELECT lxd FROM servers WHERE node_id=? AND lxd IS NOT NULL",n.id)
              .flatMap(x=>JSON.parse(x.lxd).ports||[]).map(x=>x.proto+":"+x.host));
            const proto=r.body.proto==="udp"?"udp":"tcp";
            let host=num(r.body.host);
            if (!host && !r.body.remove && spec.kind==="vm") {
              for (let i=0;i<128;i++) {
                const port=crypto.randomInt(20000,60001);
                if (!used.has(proto+":"+port)) {host=port;break;}
              }
            }
            if (spec.kind==="vm" && !r.body.remove)
              check(!used.has(proto+":"+host),"Port already reserved");
            const p = {
              host: num(host, 1024, 65535),
              guest: num(r.body.guest, 1, 65535),
              proto: r.body.proto === "udp" ? "udp" : "tcp",
              ipv6: !!r.body.ipv6,
            };
            if (spec.kind==="vm") {
              if (!r.body.remove) {
                check(!p.ipv6 && spec.ipv4 && active(n.id)?.host.vm.ips.includes(r.body.listen),"Choose a node IPv4 and deploy with a private IP reservation first");
                p.listen=r.body.listen;
              }
              Object.assign(data,{vm:true,ipv4:spec.ipv4});
            }
            spec.ports = spec.ports.filter(
              (x) => x.host !== p.host || x.proto !== p.proto,
            );
            if (!r.body.remove) spec.ports.push(p);
            Object.assign(data, p, { remove: !!r.body.remove });
          }
          if (op === "reinstall") {
            check(!row.is_suspended, "Unsuspend before reinstalling");
            check(
              (spec.kind==="vm" ? active(n.id)?.vmImages : active(n.id)?.images)?.includes(r.body.image),
              "Unavailable image",
            );
            if (spec.neofetchHost == null && active(n.id)?.host.protocol >= 6)
              spec.neofetchHost = "VIP Host";
            if (spec.kind==="vm") {
              check(!spec.iso,"Use the media manager to reinstall an ISO guest");
              const info=await call(n.id,"inventory",{vmid});
              check(!Object.keys(info.media).length,"Eject media before reinstalling");
            }
            spec.image = r.body.image;
            Object.assign(data, spec);
          }
          if (op === "password" || op === "reinstall")
            Object.assign(data, {
              username: spec.username,
              password: password(r.body.password),
            });
          if (op === "reinstall") return dispatch(r,s,n,op,data,{spec,serverId:id});
          await call(n.id, op, data);
          if (op==="password" && spec.kind==="vm") spec.loginPending=false;
          if (op === "edit" && typeof r.body.autoRenew === "boolean")
            run(
              "UPDATE servers SET auto_renew=? WHERE id=?",
              Number(r.body.autoRenew),
              id,
            );
          run(
            "UPDATE servers SET lxd=?,os_label=?,os_type=? WHERE id=?",
            JSON.stringify(spec),
            spec.image,
            osType(spec.image),
            id,
          );
        }
        audit(r.user.id, "normal_" + op, String(id), r);
        notify(id, op);
        s.json({ ok: true, message: "Operation complete" });
      });
    }),
  );
  return {
    progress,active,
    eligibleImages(nodeId, options = {}) {
      const d = limits({cores:options.cores ?? 1,memory:options.memory ?? 1024,disk:options.disk ?? 5});
      return deploymentChoices({nodeId,kind:options.kind},d).filter(x=>!x.error).flatMap(x=>x.images);
    },
    async botSnapshot(s,op,label){
      check(["snapshot","restore"].includes(op)&&/^[A-Za-z][A-Za-z0-9-]{0,29}$/.test(label));
      check(node(s.node_id)?.enabled&&!pending(s.node_id)&&active(s.node_id));
      return lock(s.node_id,()=>call(s.node_id,op,{vmid:s.vmid,label}));
    },
    async request(n, method, path) {
      const a = active(n.id);
      check(a, "Normal Node offline", 409);
      if (path === "/nodes") return [a.host];
      if (path === "/cluster/tasks") return [];
      if (path.startsWith("/cluster/resources")) return a.items;
      const m = /^\/nodes\/[^/]+\/(?:qemu|lxc)\/(\d+)\/(.+)$/.exec(path);
      check(m, "Unsupported LXD operation");
      const vmid = Number(m[1]),
        op = m[2],
        row = get(
          "SELECT * FROM servers WHERE node_id=? AND vmid=? AND lxd IS NOT NULL",
          n.id,
          vmid,
        );
      check(row, "Unknown LXD instance");
      if (op === "status/current")
        return a.items.find((i) => i.vmid === vmid) || { status: "unknown" };
      if (op.startsWith("rrddata")) return history.get(n.id + ":" + vmid) || [];
      if (op === "config" && method === "GET") {
        const d = JSON.parse(row.lxd);
        return {
          ...d,
          hostname: d.name,
          rootfs: "lxd:size=" + d.disk + "G",
          ostype: row.os_type,
          net0: "name=eth0,ip=dhcp,rate=" + d.rate / 8,
        };
      }
      check(
        method === "POST" &&
          /^status\/(start|stop|shutdown|reboot|reset)$/.test(op),
        "Unsupported LXD operation",
      );
      check(!busy.has(n.id) && pending(n.id)?.vmid !== vmid,"Operation in progress",409);
      return call(n.id, op.slice(7), { vmid });
    },
  };
};
