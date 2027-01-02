"use strict";

// Each stream is authorized by a single-use capability sent on the existing
// authenticated agent socket. It never appears in the URL or browser.
const WS = require("ws");
const streams = new WS.Server({noServer:true, maxPayload:65536, perMessageDeflate:false});
const open = ws => ws?.readyState === WS.OPEN;
const control = (t, state) => { if (open(t)) t.send(JSON.stringify(state)); };

function upgrade(r, socket, head, terms) {
  const key = /^Bearer ([a-f0-9]{64})$/.exec(r.headers.authorization || "")?.[1];
  const t = key && terms.get(key);
  if (!t?.dedicated || !open(t) || !open(t.agent) || t.stream) return socket.destroy();
  streams.handleUpgrade(r, socket, head, ws => {
    t.stream = ws;
    ws.on("error", () => ws.terminate());
    ws.on("close", code => {
      if (open(t)) t.close(code === 1000 ? 1000 : 1012);
    });
    ws.on("message", (data, binary) => {
      if (!open(t)) return;
      if (binary) {
        if (t.bufferedAmount > 1048576) return t.close(1013);
        t.send(data);
      } else {
        try {
          const msg = JSON.parse(data);
          if (msg.ready && !t.ready) {
            t.ready = true;
            control(t,{ready:true, engine:msg.engine === "rust" ? "Rust" : "PTY"});
          } else if (Number.isSafeInteger(msg.pong)) control(t,{pong:msg.pong});
        } catch { ws.close(1003); }
      }
    });
  });
}

function attach(t, w, term, vmid, send) {
  const modern = t.protocol === "alpm.v2";
  t.dedicated = modern && w.snapshot.host.protocol >= 5;
  const timer = setTimeout(() => {
    if (t.dedicated && !t.ready && open(t)) t.close(1013);
  }, 20000);
  t.once("close", () => {
    clearTimeout(timer);
    t.stream?.close();
  });
  t.on("message", (data, binary) => {
    if (!open(w)) return t.close(1012);
    if (modern && !binary) {
      let m;
      try { m = JSON.parse(data); } catch { return t.close(1003); }
      if (!m || typeof m !== "object") return t.close(1003);
      const command = Number.isSafeInteger(m.ping) ? {ping:m.ping}
        : Number.isInteger(m.ack) && m.ack > 0 && m.ack <= 262144 ? {ack:m.ack}
        : Number.isInteger(m.cols) && Number.isInteger(m.rows) &&
          m.cols >= 2 && m.cols <= 600 && m.rows >= 2 && m.rows <= 300
          ? {cols:m.cols,rows:m.rows} : null;
      if (!command) return t.close(1003);
      if (t.dedicated && open(t.stream)) send(t.stream, command);
      else if (!t.dedicated && command.ping !== undefined) control(t,{pong:command.ping});
      return;
    }
    if (!data.length) return;
    if (t.dedicated) {
      if (!t.ready || !open(t.stream) || t.stream.bufferedAmount > 1048576) return t.close(1013);
      t.stream.send(data, {binary:true});
    } else send(w, {term,input:data.toString("base64")});
  });
  send(w, {term,vmid,open:true,stream:t.dedicated});
  if (modern && !t.dedicated) control(t,{ready:true,legacy:true});
}
module.exports = {upgrade, attach};
