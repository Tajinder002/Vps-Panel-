const assert = require("node:assert/strict");
const Database = require("better-sqlite3");
const db = new Database(":memory:");
db.exec(`
  CREATE TABLE vm_templates(id INTEGER PRIMARY KEY, node_id INTEGER, lxd TEXT);
  CREATE TABLE servers(id INTEGER PRIMARY KEY, lxd TEXT);
  CREATE TABLE template_ips(id INTEGER PRIMARY KEY, template_id INTEGER, ip_address TEXT,
    status TEXT DEFAULT 'available', assigned_vmid INTEGER, assigned_server_name TEXT,
    assigned_at TEXT, server_id INTEGER, cidr TEXT, gateway TEXT);
  INSERT INTO vm_templates VALUES(1,10,'{}'),(2,10,'{}'),(3,11,'{}'),(4,10,NULL);
`);
let add,remove,guard;
const app = {
  get() {},
  post(path,admin,fn){add=fn;},
  delete(path,admin,fn){remove=fn;},
  use(path,admin,fn){guard=fn;}
};
const pools = require("./ip-pool")({
  app,db,wrap:fn=>fn,admin(){},audit(){},
  check(ok,message){if(!ok) throw Error(message);},
  active:()=>({host:{protocol:4}}),
  call:async()=>({gateway:"10.0.0.1",prefix:24})
});
const req = (id,ips) => ({params:{id,ipId:1},body:{ips},user:{id:1}});
const res = {json(){}};
(async()=>{
  await assert.rejects(add(req(1,"8.8.8.8"),res));
  await assert.rejects(add(req(4,"10.0.0.2"),res));
  await add(req(1,"10.0.0.2, 10.0.0.3"),res);
  await assert.rejects(add(req(2,"10.0.0.4 10.0.0.3"),res));
  assert.equal(pools.list(2).length,0);
  await add(req(3,"10.0.0.2"),res);
  const first={name:"test"}, second={name:"test2"};
  assert.throws(()=>pools.reserve(1,null,11,100,first));
  pools.reserve(1,null,10,100,first);
  assert.equal(first.ipv4,"10.0.0.2");
  assert.throws(()=>remove(req(1),res));
  assert.throws(()=>pools.reserve(1,1,10,101,second));
  pools.reserve(1,2,10,101,second);
  assert.equal(second.ipv4,"10.0.0.3");
  assert.throws(()=>pools.reserve(1,null,10,102,{}));
  for (const path of ["/","/ips/1","/ips/1/release"]) {
    let blocked=false;
    guard({...req(1),path,method:"DELETE"},{status(){return {json(){blocked=true;}}}},()=>{});
    assert(blocked);
  }
  pools.finish(second,101,undefined);
  assert.equal(pools.list(1)[1].status,"available");
  db.exec("INSERT INTO servers VALUES (7,'{}')");
  pools.finish(first,100,7);
  assert.equal(pools.list(1)[0].status,"used");
  db.exec("DELETE FROM servers WHERE id=7");
  assert.equal(pools.list(1)[0].status,"available");
  remove(req(1),res);
  assert.equal(pools.list(1).length,1);
  console.log("PASS Normal Node template IP reservations, rollback and release");
})().catch(err=>{ console.error(err); process.exitCode=1; });
