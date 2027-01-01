"use strict";
const net = require("node:net");
const fs = require("node:fs");
const crypto = require("node:crypto");
const isoName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,94}\.iso$/i;
const viewerReady = () => fs.existsSync("/usr/share/spice-html5/src/main.js");

function normalize(value = {}) {
  const list = (key) => Array.isArray(value?.[key]) ? value[key].slice(0,512) : [];
  return {
    kvm:value?.kvm===true, qemu:value?.qemu===true, tested:value?.tested===true,
    tpm:value?.tpm===true, firmware:value?.firmware===true,
    arch:String(value?.arch||"").slice(0,32),
    fingerprint:String(value?.fingerprint||"").slice(0,128),
    error:String(value?.error||"").slice(0,200),
    isos:list("isos").filter(x=>typeof x==="string" && isoName.test(x)),
    ips:list("ips").filter(x=>net.isIPv4(x)),
    bridges:list("bridges").filter(x=>x && /^[\w.-]{1,30}$/.test(x.name)).map(x=>({
      name:String(x.name),ipv4:String(x.ipv4),ipv6:String(x.ipv6),nat:!!x.nat
    })),
  };
}
function unavailable(n,a,vm,b={}) {
  if (!a) return "Offline";
  if (!vm) return n.allow_lxc===0 ? "Containers disabled" : "";
  if (n.allow_vm===0) return "KVM deployments disabled";
  const h=a.host.vm;
  if (a.host.protocol<7 || !h) return "Update the Normal Node agent to v7";
  if (h.error) return h.error;
  if (!h.kvm) return "Missing /dev/kvm access. Check nested virtualization";
  if (!h.qemu) return "LXD QEMU driver unavailable";
  if (!h.tested) return "Run the KVM boot test under Nodes";
  if (b.tpm && !h.tpm) return "Virtual TPM needs swtpm";
  if (b.drivers && !h.isos.includes(b.drivers)) return "Driver ISO unavailable";
  if (b.network && !h.bridges.some(x=>x.name===b.network)) return "Managed bridge unavailable";
  return "";
}
function settings(b,d,image,check,num) {
  check([undefined,"container","vm"].includes(b.kind),"Unknown guest type");
  if (b.kind!=="vm") return;
  const iso=image.startsWith("iso:") ? image.slice(4) : "";
  check(iso ? isoName.test(iso) : image.startsWith("vm:"),"Choose VM media");
  check(d.memory>=512 && d.disk>=2,"KVM needs at least 512 MiB RAM and 2 GiB disk");
  check(!b.ipv4 || net.isIPv4(b.ipv4),"Invalid IPv4 address");
  check(!b.ipv6 || net.isIPv6(b.ipv6) && !b.ipv6.includes("%"),"Invalid IPv6 address");
  check(!b.sshKey || typeof b.sshKey==="string" && /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)) [a-zA-Z0-9+/=]{32,1500}( [^\r\n]{1,128})?$/.test(b.sshKey),
    "Enter one OpenSSH public key");
  check(!b.drivers || (iso && isoName.test(b.drivers)),"Choose a driver ISO with installation media");
  check(!b.network || typeof b.network==="string" && /^[\w.-]{1,30}$/.test(b.network),"Invalid bridge");
  Object.assign(d,{kind:"vm",swap:0,iso,drivers:b.drivers||"",secureBoot:b.secureBoot===true,
    tpm:b.tpm===true,cloudInit:!iso && (b.cloudInit===true || !!b.sshKey),
    sshKey:iso ? "" : (b.sshKey||"").trim(), network:b.network||"",ipv4:b.ipv4||"",ipv6:b.ipv6||"",
    readRate:num(b.readRate||0,0,100000),writeRate:num(b.writeRate||0,0,100000)});
  if (b.saveTemplate===true) {
    check(!d.ipv4 && !d.ipv6 && !d.sshKey,"Enter guest-specific keys and IP addresses during deployment");
  }
}
function mount({app,admin,call,active,lock,capacity,node,get,run,all,wrap,check,num,audit,terms,notify}) {
  const path="/api/admin/nodes/:id/kvm";
  const requireNode = id=>{
    const n=node(num(id,1)), a=n && active(n.id);
    check(n?.enabled && a?.host.protocol>=7,"Connect the v7 node agent first",409);
    return n;
  };
  app.post(path,admin,wrap(async (r,s)=>{
    const n=requireNode(r.params.id);
    const {action,name}=r.body;
    check(["test","check","policy","remove","install"].includes(action));
    await lock(n.id,async()=>{
      if (action==="policy") {
        check(typeof r.body.lxc==="boolean" && typeof r.body.vm==="boolean");
        run("UPDATE nodes SET allow_lxc=?,allow_vm=? WHERE id=?",+r.body.lxc,+r.body.vm,n.id);
      }
      if (action==="install") {
        check(r.body.confirm===n.name,"Confirm the node name");
        await call(n.id,"vm-install",{vmid:0});
      }
      if (action==="remove") {
        check(typeof name==="string" && isoName.test(name));
        await call(n.id,"iso",{vmid:0,action,name});
      }
      const vm=normalize(await call(n.id,"vm-check",{vmid:0,boot:action==="test"}));
      if (active(n.id)) active(n.id).host.vm=vm;
      audit(r.user.id,"normal_kvm_"+action,String(n.id),r);
      s.json({vm});
    });
  }));
  // Each request contains at most 32 MiB. Apply backpressure at the agent boundary.
  app.post(path+"/iso",admin,wrap(async (r,s)=>{
    const n=requireNode(r.params.id), {name,ref}=r.query;
    check(typeof name==="string" && isoName.test(name) && typeof ref==="string" && /^[a-f0-9]{32}$/.test(ref));
    const upload=crypto.createHash("sha256").update(r.user.id+":"+n.id+":"+name+":"+ref).digest("hex").slice(0,32);
    const job=(action,data={})=>call(n.id,"iso",{vmid:0,name,ref:upload,action,...data});
    if (r.query.abort==="1") { await job("abort"); return s.json({ok:true}); }
    const size=num(r.query.size,34816,16*2**30);
    let offset=num(r.query.offset,0,size-1);
    const end=offset+num(r.headers["content-length"],1,32*2**20);
    check(r.is("application/octet-stream") && end<=size,"Invalid upload");
    try {
      let parts=[],bytes=0;
      for await (const part of r) {
        parts.push(part); bytes+=part.length;
        check(offset+bytes<=end);
        if (bytes>=1024*1024 || offset+bytes===end) {
          const next=await job("chunk",{offset,chunk:Buffer.concat(parts).toString("base64")});
          check(next===offset+bytes,"ISO transfer interrupted",409);
          offset=next; parts=[]; bytes=0;
        }
      }
      check(offset===end,"Incomplete ISO transfer");
      if (offset===size) {
        await job("finish",{offset});
        audit(r.user.id,"normal_iso_upload",n.id+" "+name,r);
      }
      s.json({offset});
    } catch(err) {
      await job("abort").catch(()=>{});
      throw err;
    }
  }));
  const tools="/api/admin/servers/:id/vm";
  function server(id) {
    const row=get("SELECT * FROM servers WHERE id=? AND type='qemu' AND lxd IS NOT NULL",num(id,1));
    check(row,"Normal Node VM not found",404);
    requireNode(row.node_id);
    return row;
  }
  app.get(tools,admin,wrap(async (r,s)=>{
    const row=server(r.params.id), id=row.node_id;
    const state=await call(id,"inventory",{vmid:row.vmid});
    const destinations=all("SELECT * FROM nodes WHERE kind='normal' AND enabled=1 AND maintenance=0 AND id<>?",id)
      .filter(x=>!unavailable(x,active(x.id),true) && active(x.id).host.vm.arch===active(id).host.vm.arch)
      .map(x=>({id:x.id,name:x.name}));
    s.json({...state,destinations,isos:active(id).host.vm.isos,viewerReady:viewerReady(),
      jobs:all("SELECT action,created FROM normal_vm_log WHERE server=? ORDER BY rowid DESC LIMIT 15",row.id)});
  }));
  app.post(tools,admin,wrap(async (r,s)=>{
    const row=server(r.params.id), id=row.node_id, vmid=row.vmid;
    const {op,label,name}=r.body, spec=JSON.parse(row.lxd);
    check(["snapshot","restore","dropSnapshot","backup","recover","dropBackup","media","migrate"].includes(op));
    check(!row.is_suspended,"Unsuspend the VM first",409);
    if (!["migrate","media"].includes(op)) check(typeof label==="string" && /^[A-Za-z][A-Za-z0-9-]{0,29}$/.test(label),"Choose a label starting with a letter, up to 30 letters, numbers or hyphens");
    if (["recover","restore","dropSnapshot","dropBackup","migrate"].includes(op))
      check(r.body.confirm===row.name,"Confirm the VPS name");
    await lock(id,async()=>{
      let result;
      if (op==="migrate") {
        check(!spec.ipv4 && !spec.ipv6 && !spec.ports.length,"Remove port mappings first. Guests with fixed addresses require manual migration");
        const dest=requireNode(r.body.destination), a=active(dest.id);
        check(dest.id!==id && !dest.maintenance && !unavailable(dest,a,true,{network:spec.network,tpm:spec.tpm}),"Ineligible destination");
        check(a.host.vm.arch===active(id).host.vm.arch && !!a.host.vm.fingerprint,"Unverified destination architecture or identity");
        check(!get("SELECT id FROM servers WHERE node_id=? AND (vmid=? OR name=? COLLATE NOCASE)",dest.id,vmid,row.name),"Conflicting guest at destination");
        const space=capacity(dest,spec);
        check(!space.error,space.error,409);
        check(![...terms.values()].some(t=>t.node===id && t.guest===vmid),"Close the console first");
        await lock(dest.id,async()=>{
          await call(id,op,{vmid,remote:r.body.remote,fingerprint:a.host.vm.fingerprint});
          const copied=await call(dest.id,"inventory",{vmid});
          const original=await call(id,"inventory",{vmid});
          check(copied.identity && copied.identity===original.identity,"Copy verification failed. Source retained.",409);
          result=await call(id,"retire",{vmid});
          check(run("UPDATE servers SET node_id=? WHERE id=? AND node_id=?",dest.id,row.id,id).changes,"Check migration manually",409);
        });
      } else {
        if (op==="media") check(typeof name==="string" && (!name || isoName.test(name)));
        result=await call(id,op,{vmid,label,name,boot:r.body.boot===true,drivers:r.body.drivers===true});
      }
      const action=[op,name||label,result?.retained].filter(Boolean).join(" ");
      run("INSERT INTO normal_vm_log(server,action) VALUES(?,?)",row.id,action);
      audit(r.user.id,"normal_vm_"+op,row.id+" "+action,r);
      notify(row.id,op);
      s.json({ok:true,retained:result?.retained});
    });
  }));
}
module.exports={normalize,unavailable,settings,mount,viewerReady};
