const { isIPv4 } = require("node:net");

function privateIPv4(ip) {
  return typeof ip === "string" && isIPv4(ip) &&
    /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(ip);
}

module.exports = function installPools({app, admin, db, active, call, wrap, check, audit}) {
  const query = sql => db.prepare(sql);
  const template = id => query("SELECT id,node_id,lxd FROM vm_templates WHERE id=? AND lxd IS NOT NULL").get(id);
  const used = id => query("SELECT 1 FROM template_ips WHERE template_id=? AND status='used'").get(id);
  const list = id => query("SELECT id,ip_address,status,assigned_server_name FROM template_ips WHERE template_id=? ORDER BY id").all(id);
  const requireAgent = node => check(active(node)?.host.protocol >= 4,
    "Bring the Normal Node online and update its agent for private IP pools.",409);

  // Do not let the generic Proxmox routes override live LXD reservations.
  app.use("/api/admin/templates/:id", admin, (req,res,next) => {
    if (req.method === "GET" || !Number.isSafeInteger(Number(req.params.id)) || !template(Number(req.params.id))) return next();
    if (req.method === "DELETE" && req.path === "/" && !used(Number(req.params.id))) return next();
    res.status(409).json({error:"Use Normal Node controls. Assigned IPs are released on VPS deletion."});
  });

  const path = "/api/admin/normal-pools/:id";
  function find(req) {
    const t = template(Number(req.params.id));
    check(t,"Normal Node template not found",404);
    return t;
  }
  app.get(path, admin, wrap(async (req,res) => {
    const t = find(req);
    let bridge, error;
    try {
      requireAgent(t.node_id);
      bridge = await call(t.node_id,"bridge",{vmid:0,addresses:[]});
    } catch(e) { error = e.message; }
    res.json({ips:list(t.id),bridge,error});
  }));
  app.post(path, admin, wrap(async (req,res) => {
    const t = find(req);
    check(!JSON.parse(t.lxd).network,"IP pools use the default bridge. Edit this template first.");
    const addresses = [...new Set(String(req.body.ips || "").trim().split(/[\s,]+/))];
    check(addresses.length <= 256 && addresses.every(privateIPv4),
      "Enter 1–256 private IPv4 addresses separated by commas or new lines.");
    requireAgent(t.node_id);
    const bridge = await call(t.node_id,"bridge",{vmid:0,addresses});
    check(privateIPv4(bridge?.gateway) && Number.isInteger(bridge.prefix) &&
      bridge.prefix >= 8 && bridge.prefix <= 30, "Invalid bridge response");
    db.transaction(() => {
      check(template(t.id)?.node_id === t.node_id,"Template changed. Refresh and retry.",409);
      const duplicate = query(`SELECT 1 FROM template_ips i JOIN vm_templates t ON t.id=i.template_id
        WHERE t.node_id=? AND i.ip_address=?`);
      const insert = query("INSERT INTO template_ips(template_id,ip_address,cidr,gateway) VALUES(?,?,?,?)");
      for (const ip of addresses) {
        check(!duplicate.get(t.node_id,ip),ip+" already belongs to a pool on this node",409);
        insert.run(t.id,ip,String(bridge.prefix),bridge.gateway);
      }
    })();
    audit(req.user.id,"normal_ips_add",String(t.id),req);
    res.json({ok:true});
  }));
  app.delete(path+"/:ipId", admin, wrap((req,res) => {
    const t = find(req);
    check(query("DELETE FROM template_ips WHERE template_id=? AND id=? AND status='available'")
      .run(t.id,Number(req.params.ipId)).changes,"IP is assigned or missing",409);
    audit(req.user.id,"normal_ip_remove",String(t.id),req);
    res.json({ok:true});
  }));

  db.exec(`CREATE TRIGGER IF NOT EXISTS normal_release_ip BEFORE DELETE ON servers
    WHEN OLD.lxd IS NOT NULL BEGIN
      UPDATE template_ips SET status='available',server_id=NULL,assigned_vmid=NULL,
        assigned_server_name='',assigned_at=NULL WHERE server_id=OLD.id;
    END`);

  function reserve(id, selected, node, vmid, spec) {
    const t = template(Number(id));
    check(t && t.node_id === node,"Use the template's original Normal Node",409);
    const ips = list(t.id);
    if (!ips.length && !selected) return;
    requireAgent(node);
    const ip = ips.find(i => i.status === "available" && (!selected || i.id === Number(selected)));
    check(ip,"No free IP in this pool for the selection. Refresh or add addresses.",409);
    check(query(`UPDATE template_ips SET status='used',assigned_vmid=?,assigned_server_name=?,
      assigned_at=CURRENT_TIMESTAMP WHERE id=? AND status='available'`).run(vmid,spec.name,ip.id).changes,
      "IP just reserved. Retry.",409);
    spec.ipv4 = ip.ip_address;
    spec.poolIpId = ip.id;
  }
  function finish(spec,vmid,serverId) {
    if (!spec.poolIpId) return;
    if (serverId) {
      check(query("UPDATE template_ips SET server_id=? WHERE id=? AND assigned_vmid=? AND status='used'")
        .run(serverId,spec.poolIpId,vmid).changes,"IP reservation missing",409);
    } else {
      query(`UPDATE template_ips SET status='available',assigned_vmid=NULL,assigned_server_name='',assigned_at=NULL
        WHERE id=? AND assigned_vmid=? AND server_id IS NULL`).run(spec.poolIpId,vmid);
    }
  }
  return {reserve,finish,list,requireAgent};
};
