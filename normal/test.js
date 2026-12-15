const assert = require("node:assert/strict"),
  { spawn } = require("child_process"),
  os = require("os"),
  path = require("path"),
  fs = require("fs"),
  WS = require("ws"),
  crypto = require("crypto");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "normal-test-"));
const port = 31000 + crypto.randomInt(9000),
  base = "http://127.0.0.1:" + port;
const child = spawn(process.execPath, ["app.js"], {
  stdio: ["ignore", "pipe", "inherit"],
  env: {
    ...process.env,
    HOST: "127.0.0.1",
    PORT: port,
    DB_PATH: path.join(root, "test.sqlite"),
    SESSION_SECRET: crypto.randomBytes(32).toString("hex"),
    ENCRYPTION_KEY: crypto.randomBytes(32).toString("hex"),
  },
});
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
let headers = { "Content-Type": "application/json" };
async function request(url, b, status = 200, method = b ? "POST" : "GET") {
  const r = await fetch(base + "/api" + url, {
    headers,
    method,
    body: JSON.stringify(b),
  });
  const j = await r.json();
  assert.equal(r.status, status, url + " " + (j.error || ""));
  if (j.csrfToken) {
    headers.Cookie = r.headers.get("set-cookie").split(";")[0];
    headers["x-csrf-token"] = j.csrfToken;
  }
  return j;
}
async function agent(name, cores) {
  const n = await request("/admin/nodes/normal", { name, cores });
  const w = new WS("ws://127.0.0.1:" + port + "/ws/normal-agent", {
    headers: { Authorization: "Bearer " + n.secret },
  });
  const state = {
    images: ["images:debian/12"],
    host: {
      cpus: 4,
      maxmem: 8 * 2 ** 30,
      freeRam: 6 * 2 ** 30,
      maxdisk: 50 * 2 ** 30,
      freeDisk: 40 * 2 ** 30,
    },
    items: [],
  };
  const update = () => w.send(JSON.stringify(state));
  const timer = setInterval(update, 5000);
  w.on("close", () => clearInterval(timer));
  w.on("message", (buf) => {
    const m = JSON.parse(buf);
    if (m.secret) return update();
    if (m.term) {
      if (m.open)
        w.send(
          JSON.stringify({
            term: m.term,
            output: Buffer.from("terminal").toString("base64"),
          }),
        );
      return;
    }
    if (!m.key) return;
    const vmid = m.data.vmid;
    if (m.op === "create")
      state.items.push({ vmid, status: "running", cpus: 2, maxmem: 1024 ** 3 });
    if (m.op === "stop") state.items[0].status = "stopped";
    update();
    w.send(JSON.stringify({ key: m.key, result: "OK" }));
  });
  await new Promise((resolve, reject) => {
    w.once("message", resolve);
    w.once("error", reject);
  });
  return n.id;
}
async function main() {
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(base + "/api/health")).ok) break;
    } catch {}
    await pause(100);
  }
  const a = {
    username: "admin",
    password: "Example-99#pass",
    email: "admin@example.org",
  };
  await request("/setup/admin", a);
  await request("/auth/login", a);
  await agent("small", 1);
  const large = await agent("large", 4);
  await pause(100);
  const b = {
    name: "guest-1",
    image: "images:debian/12",
    cores: 2,
    disk: 5,
    memory: 1024,
    password: "only-for-testing",
    userId: 1,
  };
  await request("/admin/servers/normal", { ...b, nodeId: 1 }, 409);
  await request("/admin/servers/normal", { ...b, saveTemplate: true });
  const { id, nodeId, vmid } = await request("/admin/servers/normal", b);
  assert.equal(nodeId, large);
  const url = "/servers/" + id;
  assert.equal((await request("/dashboard")).servers[0].status, "running");
  assert.equal((await request(url + "/status")).status.cpus, 2);
  assert.equal((await request(url + "/config")).config.cores, 2);
  assert((await request(url + "/rrd")).rrd.length);
  await request(url + "/edit", { ...b, cores: 3 });
  await request(url + "/forward", { host: 8300, guest: 80 });
  await request(url + "/password", b);
  await request(url + "/reinstall", b);
  await request(url + "/action", { action: "stop" });
  await request(url + "/suspend", {});
  await request(url + "/renew", { days: 30 });
  const t = new WS("ws://127.0.0.1:" + port + "/ws/normal/server/" + id, {
    headers: { Cookie: headers.Cookie, Origin: base },
  });
  await new Promise((resolve, reject) => {
    t.once("message", (v) => {
      assert.equal(v.toString(), "terminal");
      resolve();
    });
    t.once("error", reject);
  });
  t.close();
  const adminHeaders = { ...headers };
  const user = {
    username: "customer",
    password: a.password,
    email: "test@example.com",
    role: "user",
  };
  await request("/admin/users", user, 201);
  headers = { "Content-Type": "application/json" };
  await request("/auth/login", user);
  await request(url + "/normal", undefined, 404);
  await request("/admin/nodes/normal", { name: "denied" }, 403);
  const userHeaders = headers;
  headers = adminHeaders;
  await request(url + "/owner", { userId: 2 });
  headers = userHeaders;
  await request(url + "/normal");
  await request(url + "/edit", b, 403);
  headers = adminHeaders;
  console.log(
    "PASS mixed capacity, creation, template, metrics, actions, terminal, suspension, renewal and permissions",
    base,
  );
  if (process.env.HOLD) await pause(180000);
  await request(url, { confirm_vmid: vmid }, 200, "DELETE");
  console.log("PASS deletion");
}
const timer = setTimeout(
  () => {
    child.kill();
    process.exit(1);
  },
  process.env.HOLD ? 200000 : 30000,
);
main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => {
    child.kill();
    clearTimeout(timer);
    child.once("exit", () => fs.rmSync(root, { recursive: true, force: true }));
  });
