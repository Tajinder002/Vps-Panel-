const assert = require("node:assert/strict");
const {mkdtempSync,copyFileSync,readFileSync,writeFileSync,mkdirSync,rmSync,symlinkSync} = require("node:fs");
const path = require("node:path");
const {execFileSync} = require("node:child_process");
const {promisify} = require("node:util");
const Store = require("./session-store");
const root = mkdtempSync(path.join(require("node:os").tmpdir(),"panel-config-"));
async function test() {
  const file = path.join(root,"sessions.sqlite");
  const old = new (require("better-sqlite3"))(file);
  old.exec("CREATE TABLE sessions(sid PRIMARY KEY, expired, sess)");
  old.prepare("INSERT INTO sessions VALUES(?,?,?)").run("legacy",Date.now()+10000,'{"user":21}');
  old.close();
  const store = new Store(file);
  const run = (key,...args) => promisify(store[key]).call(store,...args);
  try {
    assert.equal((await run("get","legacy")).user,21);
    await run("touch","legacy",{cookie:{expires:new Date(Date.now()-100)}});
    assert.equal(await run("get","legacy"),null);
    await run("set","new",{cookie:{maxAge:60000},user:1});
    assert.equal((await run("get","new")).user,1);
    await run("destroy","new");
    assert.equal(await run("get","new"),null);
  } finally {store.close();}
  for (const [mode,host,trust,secure] of [
    ["direct","0.0.0.0","0","auto"],["proxy","127.0.0.1","1","true"],["local","127.0.0.1","0","auto"]
  ]) {
    const dir=path.join(root,mode);
    mkdirSync(path.join(dir,"scripts"),{recursive:true});
    symlinkSync(path.resolve("node_modules"),path.join(dir,"node_modules"),"junction");
    copyFileSync("scripts/setup-env.js",path.join(dir,"scripts/setup-env.js"));
    writeFileSync(path.join(dir,".env.example"),readFileSync(".env.example","utf8").replace("PORT=3000","PORT=8181"));
    const setup=(m)=>execFileSync(process.execPath,["scripts/setup-env.js","--mode",m],{cwd:dir});
    const example = path.join(dir,".env.example");
    writeFileSync(example,readFileSync(example,"utf8").replace("SETUP_MODE=ask","SETUP_MODE="+mode));
    execFileSync(process.execPath,["scripts/setup-env.js"],{cwd:dir});
    const data = readFileSync(path.join(dir,".env"),"utf8");
    const env = require("dotenv").parse(data);
    assert.deepEqual([env.HOST,env.PORT,env.TRUST_PROXY,env.COOKIE_SECURE],[host,"8181",trust,secure]);
    assert.equal(env.SETUP_MODE,undefined);
    for (const key of ["SESSION_SECRET","ENCRYPTION_KEY"]) assert.match(env[key],/^[0-9a-f]{64}$/);
    assert.notEqual(env.SESSION_SECRET,env.ENCRYPTION_KEY);
    setup("local");
    assert.equal(readFileSync(path.join(dir,".env"),"utf8"),data);
  }
  console.log("PASS legacy SQLite sessions, expiry, all setup modes and custom template port");
}
test().finally(()=>rmSync(root,{recursive:true,force:true})).catch(err=>{console.error(err);process.exitCode=1;});
