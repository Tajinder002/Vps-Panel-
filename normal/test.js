const assert = require("node:assert/strict"),
  { spawn } = require("child_process"),
  os = require("os"),
  path = require("path"),
  fs = require("fs"),
  WS = require("ws"),
  crypto = require("crypto");
function testExpiry() {
  const source = fs.readFileSync("public/assets/panel-core.js","utf8");
  const local = require("node:vm").runInNewContext("("+source.slice(source.indexOf("function localExpiry"),source.indexOf("async function api(url")).trim()+")");
  const zone = process.env.TZ;
  try {
    process.env.TZ="Asia/Kolkata";
    const stamp = "2026-12-18T16:30:00.000Z";
    assert.equal(local(stamp),"2026-12-18T22:00");
    assert.equal(new Date(local(stamp)).toISOString(),stamp);
    process.env.TZ="America/New_York";
    assert.equal(local("2026-07-01T12:00:00Z"),"2026-07-01T08:00");
    assert.equal(local("2026-01-01T12:00:00Z"),"2026-01-01T07:00");
  } finally {
    if(zone===undefined) delete process.env.TZ;
    else process.env.TZ=zone;
  }
}
testExpiry();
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
let rejectStop = false;
let headers = { "Content-Type": "application/json" };
async function request(url, b, status = 200, method = b ? "POST" : "GET") {
  const r = await fetch(base + "/api" + url, {
    headers,
    method,
    body: JSON.stringify(b),
  });
  const j = await r.json();
  if (r.status === 202 && j.job && status===200) {
    for (let i=0;i<80;i++) {
      const x=await request("/normal/jobs/"+j.job);
      if (!x.pending) { assert(!x.error,x.error); return x; }
      await pause(30);
    }
    assert.fail("job did not complete");
  }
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
    images: ["images:debian/12", "images:"+name, "images:debian/12"],
    host: {
      protocol: name==="large" ? 5 : 3,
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
    if (m.term && m.stream && m.open) {
      const stream = new WS("ws://127.0.0.1:"+port+"/ws/normal-stream", {
        headers:{Authorization:"Bearer "+m.term}
      });
      stream.on("open",()=>stream.send(JSON.stringify({ready:true,engine:"pty"})));
      stream.on("message",(data,binary)=>{
        if (binary) stream.send(data);
        else if (JSON.parse(data).ping) stream.send(JSON.stringify({pong:JSON.parse(data).ping}));
      });
      return;
    }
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
    if (m.op === "stop" && rejectStop) return w.send(JSON.stringify({key:m.key,error:"stop refused"}));
    if (m.op === "stop") state.items[0].status = "stopped";
    update();
    const result = m.op === "images" && m.data.action==="list" ?
      {local:[],remote:state.images,cached:[]} : "OK";
    const reply = JSON.stringify({ key: m.key, result });
    if (m.tracked) {
      setTimeout(()=>{ w.send(reply); w.send(reply); },150);
    } else w.send(reply);
  });
  await new Promise((resolve, reject) => {
    w.once("message", resolve);
    w.once("error", reject);
  });
  return n.id;
}
async function testExpiryRace() {
  const src = fs.readFileSync("app.js","utf8");
  const db = new (require("better-sqlite3"))(":memory:");
  try {
    db.exec(`
      CREATE TABLE nodes(id,name,host,port,token_id,token_secret_enc,tls_verify,enabled);
      INSERT INTO nodes(id) VALUES(1);
      CREATE TABLE servers(id,node_id,expires_at,is_suspended,auto_renew,suspended_at,suspend_reason,expired_at);
      INSERT INTO servers VALUES(1,1,'2000-01-01',0,0,NULL,NULL,NULL);
    `);
    const actions = [];
    const ctx = {
      db, getNode:()=>({kind:"normal"}), ensureServerPveNode:async()=>"lxd",
      serverEndpoint:(_,suffix)=>suffix, audit:()=>{}, notifyVpsChanged:()=>{},
      console:{log(){},error(msg,err){throw Error(msg+err);}},
      pve:async (_,method)=>{
        actions.push(method);
        if (method === "GET") db.exec("UPDATE servers SET expires_at='2099-01-01'");
        return {status:"running"};
      }
    };
    const run = require("node:vm").runInNewContext(
      src.slice(src.indexOf("async function stopForSuspension"),src.indexOf("// One-click Suspend VPS")) +
      src.slice(src.indexOf("let isCheckingExpired"),src.indexOf("function buildPveWsTarget")) +
      "\ncheckExpiredServers", ctx);
    await run();
    assert.deepEqual(actions,["GET"]);
    assert.equal(db.prepare("SELECT is_suspended FROM servers").get().is_suspended,0);
    db.exec("UPDATE servers SET expires_at='2000-01-01'");
    ctx.pve=async (_,method)=>{
      if(method==="POST")db.exec("UPDATE servers SET expires_at='2099-01-01'");
      return {status:"running"};
    };
    await run();
    assert.equal(db.prepare("SELECT is_suspended FROM servers").get().is_suspended,0);
  } finally {db.close();}
}
async function main() {
  await testExpiryRace();
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(base + "/api/health")).ok) break;
    } catch {}
    await pause(100);
  }
  for(const asset of ["/xterm/css/xterm.css","/xterm/lib/xterm.js","/xterm-addon-fit/lib/addon-fit.js","/xterm-addon-webgl/lib/addon-webgl.js","/assets/normal-terminal.js","/assets/deploy.css"]) {
    const response = await fetch(base+asset);
    assert.equal(response.status,200,asset);
    assert.match(response.headers.get("content-type"),/javascript|css/);
  }
  const a = {
    username: "admin",
    password: "Example-99#pass",
    email: "admin@example.org",
  };
  await request("/setup/admin", a);
  await request("/auth/login", a);
  const discordURL="/admin/discord-management";
  const page=await fetch(base+"/admin/discord",{headers});
  assert.equal(page.status,200);
  assert.match(await page.text(),/Discord management/);
  assert.equal((await request(discordURL)).config.enabled,false);
  await request(discordURL,{op:"save",config:{url:"http://invalid.example"}},400);
  const saved=await request(discordURL,{op:"save",config:{brand:"Admin test",url:"https://panel.example.com"}});
  assert.equal(saved.config.brand,"Admin test");
  assert(!JSON.stringify(saved).includes("DISCORD_BOT_TOKEN"));
  await agent("small", 1);
  const large = await agent("large", 4);
  await pause(100);
  const preview = "/admin/servers/normal/images?memory=1024&disk=5&cores=2";
  assert.deepEqual((await request(preview)).images,["images:debian/12","images:large"]);
  assert.deepEqual((await request(preview+"&nodeId=1")).images,[]);
  assert.deepEqual((await request(preview+"&nodeId=1")).catalog,["images:debian/12","images:small"]);
  assert.match((await request(preview+"&nodeId=1")).reason,/CPU cores/);
  assert.deepEqual((await request(preview.replace("cores=2","cores=1")+"&nodeId=1")).images,
    ["images:debian/12","images:small"]);
  assert.deepEqual((await request(preview.replace("disk=5","disk=200"))).images,[]);
  const b = {
    name: "guest-1",
    image: "images:debian/12",
    cores: 2,
    disk: 5,
    memory: 1024,
    password: "only-for-testing",
    userId: 1,
  };
  assert.match((await request("/admin/servers/normal", { ...b, nodeId: 1 }, 409)).error,/CPU cores/);
  assert.match((await request("/admin/servers/normal", {...b, disk:200},409)).error,/Disk .*requested 200, available 40/);
  assert.match((await request("/admin/servers/normal", {...b, memory:7900},409)).error,/RAM .*available 6144/);
  assert.match((await request("/admin/servers/normal", {...b, image:"missing"},409)).error,/OS unavailable/);
  await request("/admin/servers/normal", {...b, disk:200, saveTemplate:true});
  await request("/admin/servers/normal", { ...b, saveTemplate: true });
  const adminNode="/admin/nodes/"+large;
  await request(adminNode+"/maintenance",{maintenance:true});
  assert.equal((await request(adminNode+"/details")).maintenance,true);
  assert.deepEqual((await request(preview)).images,[]);
  assert.match((await request("/admin/servers/normal",{...b,nodeId:large},409)).error,/Maintenance/);
  assert.match((await request("/admin/servers/normal",b,409)).error,/Maintenance/);
  assert((await request(adminNode+"/images",{action:"list"})).remote.includes(b.image));
  await request(adminNode+"/images",{action:"download",image:"missing"},409);
  await request(adminNode+"/images",{action:"remove",fingerprint:"oops"},400);
  for(const action of ["refresh","download","remove"])
    assert((await request(adminNode+"/images",{action,image:b.image,fingerprint:"a".repeat(64)})).ok);
  await request(adminNode+"/maintenance",{maintenance:false});
  const queued = await request("/admin/servers/normal",b,202);
  const path = "/normal/jobs/"+queued.job;
  assert((await request(path)).pending);
  assert.match((await request("/admin/servers/normal",b,409)).error,/already pending/);
  let outcome;
  for(let i=0;i<100;i++){
    outcome=await request(path);
    if(!outcome.pending)break;
    await pause(25);
  }
  const { id,nodeId,vmid }=outcome;
  assert.equal((await request("/dashboard")).servers.length,1);
  assert.equal(nodeId, large);
  const url = "/servers/" + id;
  assert.equal((await request("/dashboard")).servers[0].status, "running");
  assert.equal((await request(url + "/status")).status.cpus, 2);
  assert.equal((await request(url + "/config")).config.cores, 2);
  assert((await request(url + "/rrd")).rrd.length);
  assert.equal((await request(url + "/normal")).spec.startup, "restore");
  await request(url + "/edit", { ...b, startup: "invalid" }, 400);
  await request(url + "/edit", { ...b, cores: 3, startup: "off" });
  assert.equal((await request(url + "/normal")).spec.startup, "off");
  await request(url + "/edit", { ...b, cores: 3 });
  assert.equal((await request(url + "/normal")).spec.startup, "off");
  await request(url + "/forward", { host: 8300, guest: 80 });
  await request(url + "/password", b);
  await request(url + "/reinstall", b);
  await request(adminNode+"/maintenance",{maintenance:true});
  assert.equal((await request(url+"/status")).status.status,"running");
  rejectStop = true;
  await request(url + "/suspend", {}, 409);
  await request(url + "/toggle-suspend", {}, 409);
  assert(!((await request("/dashboard")).servers[0].is_suspended));
  rejectStop = false;
  await request(url + "/action", { action: "stop" });
  await request(adminNode+"/maintenance",{maintenance:false});
  await request(url + "/suspend", {});
  await request(url + "/renew", { days: 30 });
  await request(url + "/edit", { ...b, cores:3, autoRenew:true });
  assert.equal((await request(url + "/normal")).autoRenew,true);
  await request(url + "/renew",{lifetime:true});
  assert.equal((await request(url + "/normal")).autoRenew,false);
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
  const modern = new WS("ws://127.0.0.1:"+port+"/ws/normal/server/"+id,"alpm.v2",{
    headers:{Cookie:headers.Cookie,Origin:base}
  });
  const payload = crypto.randomBytes(16384);
  await new Promise((resolve,reject)=>{
    modern.on("error",reject);
    modern.on("message",(data,binary)=>{
      if (binary) {
        assert.deepEqual(data,payload);
        return resolve();
      }
      const msg=JSON.parse(data);
      if (msg.ready) {
        assert.equal(msg.engine,"PTY");
        modern.send(JSON.stringify({ping:123}));
      } else {
        assert.equal(msg.pong,123);
        modern.send(payload);
      }
    });
  });
  modern.close();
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
  await request(discordURL,undefined,403);
  await request(discordURL,{op:"save",config:{}},403);
  await request(adminNode+"/maintenance",{maintenance:true},403);
  await request(adminNode+"/images",{action:"list"},403);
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
