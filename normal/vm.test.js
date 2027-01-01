"use strict";
// In-memory panel + simulated agent. Run with node normal/vm.test.js.
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const Database = require("better-sqlite3");
const WS = require("ws");
const { commands } = require("../discord/commands");
const vm = require("./vm");

async function main() {
  const defs=commands({disabled:[]});
  for(const name of ["create-kvm","create-lxc","kvm-status","vm-snapshot","vm-console","vm-reinstall","vm-resources","vm-migrate"])
    assert.equal(defs.find(d=>d.name===name)?.default_member_permissions,"0");
  assert.equal(new Set(defs.map(x=>x.name)).size,defs.length);
  assert(defs.find(x=>x.name==="admin").options.length<=25);
  const safe=vm.normalize({isos:["ok.iso","../../secret.iso"],ips:["0.0.0.0/0","192.0.2.1"],tested:"true"});
  assert.deepEqual(safe.isos,["ok.iso"]);
  assert.deepEqual(safe.ips,["192.0.2.1"]);
  assert.equal(safe.tested,false);

  const db=new Database(":memory:"), server=new EventEmitter();
  db.exec(`CREATE TABLE users(id INTEGER PRIMARY KEY,username,active,role);
    INSERT INTO users VALUES(1,'admin',1,'admin');
    CREATE TABLE nodes(id INTEGER PRIMARY KEY,name,kind,enabled DEFAULT 1,caps DEFAULT '{}');
    INSERT INTO nodes(id,name,kind) VALUES(1,'first','normal'),(2,'second','normal');
    CREATE TABLE servers(id INTEGER PRIMARY KEY,user_id,node_id,vmid,type,pve_node,name,os_type,os_label,
      provision_mode,duration_days,expires_at,auto_renew,is_suspended DEFAULT 0);
    CREATE TABLE vm_templates(id INTEGER PRIMARY KEY,name,type,node_id,template_source,cores,memory,swap,disk_size);
    CREATE TABLE template_ips(id INTEGER PRIMARY KEY,template_id,ip_address,status,server_id,assigned_vmid,assigned_server_name,assigned_at);`);
  const routes=new Map();
  const app=Object.fromEntries(["get","post","use","delete"].map(method=>[method,(path,...middleware)=>{
    routes.set(method+" "+path,middleware.at(-1));
  }]));
  const noop=()=>{};
  const panel=require("./index")({app,server,db,admin:noop,online:noop,audit:noop,notify:noop,
    expiry:()=>({duration_days:0,expires_at:null}),
    owned:(r,id)=>db.prepare("SELECT * FROM servers WHERE id=?").get(id)});
  const request=(route,body={},extra={})=>new Promise((resolve,reject)=>{
    const fn=routes.get(route);
    if (!fn) return reject(Error("Missing route "+route));
    const res={json:resolve,set(){return this;},status(){return this;}};
    fn({user:{id:1,role:"admin"},body,query:body,params:{id:1},...extra},res,reject);
  });
  const orig=WS.Server.prototype.handleUpgrade;
  WS.Server.prototype.handleUpgrade=(r,s,h,done)=>done(s);
  try {
    const host={protocol:7,cpus:8,maxdisk:128*2**30,freeDisk:120*2**30,maxmem:8*2**30,freeRam:7*2**30,
      vm:{arch:"x86_64",qemu:true,kvm:true,tested:false,tpm:true,isos:["Windows.iso","virtio.iso"],ips:["192.0.2.1"],bridges:[{name:"lxdbr0"}]}};
    const agents=[];
    for (const id of [1,2]) {
      const secret="test-"+id, digest=require("crypto").createHash("sha256").update(secret).digest("hex");
      db.prepare("INSERT INTO normal_keys VALUES(?,?,0)").run(id,digest);
      const socket=new EventEmitter();
      const send=m=>socket.emit("message",JSON.stringify(m));
      const state={items:[],images:["ubuntu:22.04","vm:ubuntu:22.04"],host:structuredClone(host)};
      state.host.vm.fingerprint=String(id).repeat(64);
      const messages=[];
      socket.readyState=1;
      socket.send=raw=>{
        const msg=JSON.parse(raw);
        messages.push(msg);
        if(msg.key && !msg.tracked) queueMicrotask(()=>send({key:msg.key,result:msg.op==="vm-check"?state.host.vm:{media:{}}}));
      };
      socket.terminate=()=>assert.fail("Agent unexpectedly disconnected");
      server.emit("upgrade",{url:"/ws/normal-agent",headers:{authorization:"Bearer "+secret}},socket,{});
      send(state);
      agents.push({state,send,messages});
    }
    const create="post /api/admin/servers/normal", images="get /api/admin/servers/normal/images";
    const vmSpec={kind:"vm",name:"vip",userId:1,cores:2,memory:2048,disk:20,image:"vm:ubuntu:22.04",password:"example-test-password"};
    assert.deepEqual((await request(images,vmSpec)).images,[]);
    assert.deepEqual((await request(images,{...vmSpec,kind:"container"})).images,["ubuntu:22.04"]);
    await assert.rejects(request(create,vmSpec),/boot test/);
    const {state,send,messages}=agents[0];
    const selected={...vmSpec,nodeId:1};
    const blocked=await request(images,selected);
    assert.match(blocked.reason,/boot test/);
    assert(blocked.preview.includes(vmSpec.image));
    assert.equal(blocked.refreshNode,1);
    state.host.protocol=8;
    state.host.vm.tested=true;
    const original=state.images, media=state.host.vm.isos;
    state.host.vm.isos=[];
    state.images=["ubuntu:22.04"];
    state.imageStatus={scanning:true,failed:[]};
    send(state);
    assert.match((await request(images,selected)).reason,/Scanning VM images/);
    state.imageStatus={scanning:false,failed:["ubuntu","images","private error detail"]};
    send(state);
    const empty=await request(images,selected);
    assert.match(empty.reason,/lookup failed for ubuntu, images/);
    assert(!empty.reason.includes("private error detail"));
    assert.deepEqual(empty.preview,[]);
    state.images.push("vm:local:Debian-12-123456789abc","vm:canonical:debian/12/cloud","vm:unexpected:bad");
    send(state);
    const catalog=["vm:canonical:debian/12/cloud","vm:local:Debian-12-123456789abc"];
    assert.deepEqual((await request(images,selected)).images,catalog);
    const large=await request(images,{...selected,disk:512});
    assert.deepEqual(large.images,[]);
    assert.deepEqual(large.preview,catalog);
    assert.match(large.reason,/Disk/);
    await assert.rejects(request(create,{...selected,image:catalog[0],disk:512}),/Disk/);
    state.host.vm.isos=media;
    state.images=original;
    send(state);
    assert.deepEqual((await request(images,vmSpec)).images.sort(),["iso:Windows.iso","iso:virtio.iso","vm:ubuntu:22.04"]);
    await assert.rejects(request(create,{...vmSpec,image:"ubuntu:22.04"}),/VM media/);
    await assert.rejects(request(create,{...vmSpec,kind:"container"}),/OS unavailable/);
    await assert.rejects(request(create,{...vmSpec,network:"unmanaged"}),/bridge unavailable/);
    await assert.rejects(request(create,{...vmSpec,sshKey:"PRIVATE KEY"}),/OpenSSH/);
    await assert.rejects(request(create,{...vmSpec,cores:20}),/CPU cores/);
    const template=await request(create,{...vmSpec,saveTemplate:true});
    const saved=db.prepare("SELECT * FROM vm_templates WHERE id=?").get(template.id);
    assert.equal(saved.type,"qemu");
    assert(!saved.lxd.includes(vmSpec.password));
    await assert.rejects(request(create,{...vmSpec,kind:"container",image:"ubuntu:22.04",saveTemplate:true,updateTemplateId:template.id}),/template type/);
    db.prepare("INSERT INTO template_ips(id,template_id,ip_address,status) VALUES(1,?,'10.0.0.5','available')").run(template.id);
    const ipState=()=>db.prepare("SELECT status FROM template_ips WHERE id=1").get().status;
    const failed=await request(create,{...vmSpec,poolTemplateId:template.id});
    assert.equal(ipState(),"used");
    assert(!db.prepare("SELECT payload FROM normal_operations WHERE key=?").get(failed.job).payload.includes(vmSpec.password));
    send({key:failed.job,error:"Start refused"});
    assert.equal(ipState(),"available");
    const result=await request(create,{...vmSpec,poolTemplateId:template.id});
    const sent=messages.find(m=>m.key===result.job);
    assert.equal(sent.data.ipv4,"10.0.0.5");
    assert.equal(sent.data.kind,"vm");
    send({key:result.job,result:{loginPending:true}});
    const row=db.prepare("SELECT * FROM servers").get();
    assert.equal(row.type,"qemu");
    assert.equal(JSON.parse(row.lxd).loginPending,true);
    assert.equal(row.os_type,"22.04");
    assert(!row.lxd.includes(vmSpec.password));
    const cfg=await panel.request({id:1},"GET","/nodes/lxd/qemu/"+row.vmid+"/config");
    assert.equal(cfg.image,vmSpec.image);
    const act=(path,b)=>request("use /api/servers/:id,/api/admin/servers/:id",b,{method:"POST",path:"/"+path});
    await act("forward",{host:0,guest:22,listen:"192.0.2.1"});
    assert(messages.find(x=>x.op==="forward").data.host>=20000);
    await act("edit",{cores:1,memory:1024,disk:21});
    assert.equal(messages.find(x=>x.op==="edit").data.kind,"vm");
    await assert.rejects(act("reinstall",{image:"ubuntu:22.04",password:vmSpec.password}),/Unavailable/);
    const iso=await request(create,{...vmSpec,name:"windows",image:"iso:Windows.iso",drivers:"virtio.iso",password:undefined});
    const install=messages.find(x=>x.key===iso.job);
    assert.equal(install.data.iso,"Windows.iso");
    assert.equal(install.data.neofetchHost,"");
    send({key:iso.job,result:"OK"});
    const tools="post /api/admin/servers/:id/vm";
    await assert.rejects(request(tools,{op:"restore",label:"test"}),/Confirm/);
    await request(tools,{op:"snapshot",label:"test"});
    assert.equal(db.prepare("SELECT action FROM normal_vm_log").get().action,"snapshot test");
    await assert.rejects(request(tools,{op:"migrate",confirm:"vip",destination:2}),/fixed addresses/);
    await request("post /api/admin/nodes/:id/kvm",{action:"policy",lxc:true,vm:false});
    assert.deepEqual((await request(images,vmSpec)).images,[]);
    console.log("PASS KVM capability gate, placement, templates, IP rollback, resources, NAT, ISO, policy and Discord definitions");
  } finally {WS.Server.prototype.handleUpgrade=orig;db.close();}
}
main().catch(err=>{console.error(err);process.exitCode=1;});
