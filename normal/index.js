const crypto = require("crypto"),
  fs = require("fs"),
  WS = require("ws");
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
    ["nodes", "kind", "TEXT DEFAULT 'pve'"],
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
        360000,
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
                if (m.end) t.close();
                else if (t.readyState === 1)
                  t.send(Buffer.from(m.output, "base64"));
              }
              return;
            }
            if (m.key) return w.jobs.get(m.key)?.(m);
            if (!Array.isArray(m.items) || !Array.isArray(m.images) || !m.host)
              return w.terminate();
            const now = Date.now();
            w.seen = now;
            if (!w.snapshot) online(n);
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
                  "freeDisk",
                  "freeRam",
                ].map((k) => [k, Math.max(0, Number(x[k]) || 0)]),
              );
            const items = m.items.map((x) => ({
              ...clean(x),
              vmid: num(x.vmid, 1, 2147483647),
              status: x.status === "running" ? "running" : "stopped",
              node: "lxd",
              type: "lxc",
            }));
            w.snapshot = {
              host: { ...clean(m.host), node: "lxd", status: "online" },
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
            const locked = all(
              "SELECT vmid FROM servers WHERE node_id=? AND is_suspended=1",
              id,
            ).map((x) => x.vmid);
            if (locked.length) send(w, { locked });
          } catch {
            w.terminate();
          }
        });
      });
      return;
    }
    const match = /^\/ws\/normal\/(node|server)\/(\d+)$/.exec(r.url);
    if (!match) return;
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
        return { id: row.node_id, vmid: row.vmid };
      }
      try {
        const { id, vmid } = target(),
          w = peers.get(id);
        check(active(id) && node(id)?.enabled);
        terminal.handleUpgrade(r, s, h, (t) => {
          const term = token();
          terms.set(term, t);
          t.agent = w;
          audit(uid, "normal_terminal", id + ":" + vmid, r);
          send(w, { term, vmid, open: true });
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
    wrap((r, s, next) => {
      const n = node(Number(r.params.id));
      if (!n) return next();
      if (r.method === "DELETE") {
        check(!busy.has(n.id), "Node busy");
        check(
          !get("SELECT id FROM servers WHERE node_id=?", n.id),
          "Delete or move assigned servers first",
        );
        peers.get(n.id)?.terminate();
        return next();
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
          online: !!active(n.id),
          caps: JSON.parse(n.caps),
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
  function room(n, d, omit = 0) {
    const h = active(n.id)?.host;
    if (!h || !n.enabled || (!omit && busy.has(n.id))) return -1;
    const c = JSON.parse(n.caps),
      used = all(
        "SELECT lxd FROM servers WHERE node_id=? AND id!=?",
        n.id,
        omit,
      ).map((x) => JSON.parse(x.lxd));
    const available = ["cores", "memory", "disk"].map((k, i) => {
      const physical = [h.cpus, h.maxmem / 2 ** 20, h.maxdisk / 2 ** 30][i];
      const total = Math.min(c[k] || physical, physical);
      return (
        (total - d[k] - used.reduce((sum, x) => sum + x[k], 0)) /
        Math.max(total, 1)
      );
    });
    const old = omit
      ? JSON.parse(get("SELECT lxd FROM servers WHERE id=?", omit).lxd)
      : { disk: 0, memory: 0 };
    if (
      h.freeDisk < (d.disk - old.disk) * 2 ** 30 ||
      h.freeRam < (d.memory - old.memory) * 2 ** 20
    )
      return -1;
    return Math.min(...available);
  }
  async function lock(id, fn) {
    check(!busy.has(id), "Node busy, retry shortly", 409);
    busy.add(id);
    try {
      return await fn();
    } finally {
      busy.delete(id);
    }
  }
  const create = "/api/admin/servers/normal";
  app.get(create, admin, (r, s) =>
    s.json({
      nodes: all(
        "SELECT id,name FROM nodes WHERE kind='normal' AND enabled=1",
      ).map((n) => ({
        ...n,
        images: active(n.id)?.images || [],
        online: !!active(n.id),
      })),
      users: all("SELECT id,username FROM users WHERE active=1"),
      templates: all(
        "SELECT id,name,node_id,lxd FROM vm_templates WHERE lxd IS NOT NULL",
      ),
    }),
  );
  app.post(
    create,
    admin,
    wrap(async (r, s) => {
      const b = r.body,
        d = limits(b),
        image = b.image;
      num(b.nodeId || 0);
      check(typeof b.name === "string");
      const choices = all(
        "SELECT * FROM nodes WHERE kind='normal' AND enabled=1",
      )
        .filter(
          (n) =>
            (!Number(b.nodeId) || n.id === Number(b.nodeId)) &&
            active(n.id)?.images.includes(image),
        )
        .map((n) => [n, room(n, d)])
        .filter((x) => x[1] >= 0)
        .sort((a, b) => b[1] - a[1]);
      const n = choices[0]?.[0];
      check(n, "No online node with this image and enough capacity", 409);
      const name = b.name;
      check(
        typeof name === "string" &&
          /^[a-zA-Z][a-zA-Z0-9-]{0,61}[a-zA-Z0-9]$/.test(name),
        "Use a hostname of 2–63 letters, digits or hyphens",
      );
      if (b.saveTemplate === true) {
        const id = run(
          "INSERT INTO vm_templates(name,type,node_id,template_source,cores,memory,swap,disk_size,lxd) VALUES(?,'lxc',?,?,?,?,?,?,?)",
          name,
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
      await lock(n.id, async () => {
        await call(n.id, "create", {
          ...spec,
          vmid,
          password: password(b.password),
        });
        let id;
        try {
          id = run(
            "INSERT INTO servers(user_id,node_id,vmid,type,pve_node,name,lxd,os_type,os_label,provision_mode,duration_days,expires_at,auto_renew) VALUES(?,?,?,'lxc','lxd',?,?,?,?,'lxd',?,?,?)",
            user,
            n.id,
            vmid,
            name,
            JSON.stringify(spec),
            image.split(":")[1].split("/")[0],
            image,
            exp.duration_days,
            exp.expires_at,
            Number(b.autoRenew === true),
          ).lastInsertRowid;
        } catch (e) {
          await call(n.id, "delete", { vmid });
          throw e;
        }
        audit(r.user.id, "normal_create", String(id), r);
        notify(id, "create");
        s.json({ ok: true, id, nodeId: n.id, vmid });
      });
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
          images: active(n.id)?.images || [],
        });
      check(
        (op === "delete" ? r.method === "DELETE" : r.method === "POST") &&
          [
            "delete",
            "edit",
            "password",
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
          if (op === "edit") {
            if (r.body.autoRenew)
              check(row.duration_days > 0, "Renew with a duration first");
            const d = limits(r.body);
            const space = room(n, d, id);
            check(
              space >= 0 && d.disk >= spec.disk,
              "Insufficient capacity or disk shrink requested",
            );
            Object.assign(spec, d);
            Object.assign(data, d);
          }
          if (op === "forward") {
            const p = {
              host: num(r.body.host, 1024, 65535),
              guest: num(r.body.guest, 1, 65535),
              proto: r.body.proto === "udp" ? "udp" : "tcp",
              ipv6: !!r.body.ipv6,
            };
            spec.ports = spec.ports.filter(
              (x) => x.host !== p.host || x.proto !== p.proto,
            );
            if (!r.body.remove) spec.ports.push(p);
            Object.assign(data, p, { remove: !!r.body.remove });
          }
          if (op === "reinstall") {
            check(!row.is_suspended, "Unsuspend before reinstalling");
            check(
              active(n.id)?.images.includes(r.body.image),
              "Unavailable image",
            );
            spec.image = r.body.image;
            Object.assign(data, spec);
          }
          if (op === "password" || op === "reinstall")
            Object.assign(data, {
              username: spec.username,
              password: password(r.body.password),
            });
          await call(n.id, op, data);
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
            spec.image.split(":")[1].split("/")[0],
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
    active,
    async request(n, method, path) {
      const a = active(n.id);
      check(a, "Normal Node offline", 409);
      if (path === "/nodes") return [a.host];
      if (path === "/cluster/tasks") return [];
      if (path.startsWith("/cluster/resources")) return a.items;
      const m = /^\/nodes\/[^/]+\/lxc\/(\d+)\/(.+)$/.exec(path);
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
      return call(n.id, op.slice(7), { vmid });
    },
  };
};
