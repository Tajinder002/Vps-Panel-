(() => {
  const $ = id => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const type = params.get("type"), id = params.get("id");
  if (!["server","node"].includes(type) || !/^[1-9]\d*$/.test(id)) {
    $("state").textContent = "Open a terminal from the panel.";
    return;
  }
  if (!window.Terminal || !window.FitAddon) {
    $("state").textContent = "Terminal libraries unavailable. Check panel dependencies.";
    return;
  }
  document.title = document.querySelector("h1").textContent =
    (type === "node" ? "Node root" : "VPS terminal") + " #" + id;
  const url = (location.protocol === "https:" ? "wss://" : "ws://") +
    location.host + "/ws/normal/" + type + "/" + id;
  const tabs = new Set(), encoder = new TextEncoder();
  let active, count = 0, leaving = false, fitFrame, lastRefresh = 0;
  const live = s => s?.ready && s.ws.readyState === 1;
  const control = (s, msg) => { if (live(s)) s.ws.send(JSON.stringify(msg)); };
  function draw(s) {
    if (s !== active) return;
    $("state").textContent = s.status;
    $("state").dataset.live = String(!!live(s));
    $("size").textContent = s.t.cols + " × " + s.t.rows;
    $("ping").textContent = s.latency || "";
    $("engine").textContent = s.engine || "";
    $("retry").disabled = s.ws?.readyState < 2;
    $("paste").disabled = !live(s);
    $("new").disabled = tabs.size >= 6;
    $("gpu").textContent = s.gpu ? "GPU on" : "GPU off";
    $("gpu").setAttribute("aria-pressed",String(!!s.gpu));
    $("gpu").disabled = !!s.loadingGpu;
    $("note").textContent = s.note || "";
  }
  function fit() {
    cancelAnimationFrame(fitFrame);
    fitFrame = requestAnimationFrame(() => {
      const s = active;
      if (!s || !s.el.clientHeight) return;
      if (!s.legacy) {
        const size = s.fit.proposeDimensions();
        if (size) s.t.resize(Math.min(600,size.cols), Math.max(2,Math.min(300,size.rows)));
        if (live(s)) control(s, {cols:s.t.cols, rows:s.t.rows});
      } else s.t.resize(80,24);
      draw(s);
    });
  }
  function ping(s) {
    if (!live(s)) return;
    if (s.sent && performance.now()-s.sent > 15000) {
      s.latency = "Waiting for reply";
      draw(s);
      if (performance.now()-s.sent > 45000) s.ws.close(4012,"Timeout");
    } else if (!s.sent) {
      s.sent = performance.now();
      control(s,{ping:++s.seq});
    }
  }
  function connect(s) {
    if (leaving || !tabs.has(s) || s.ws?.readyState < 2) return;
    clearTimeout(s.timer);
    s.ready = false;
    s.sent = 0;
    s.legacy = false;
    s.engine = s.latency = "";
    s.status = "Connecting…";
    if (s.ws) s.t.reset();
    const ws = s.ws = new WebSocket(url,"alpm.v2");
    ws.binaryType = "arraybuffer";
    draw(s);
    const deadline = setTimeout(() => {
      if (!s.ready && s.ws === ws) ws.close(4012,"Timeout");
    },25000);
    let ack = 0;
    ws.onmessage = e => {
      if (ws !== s.ws || !tabs.has(s)) return;
      if (typeof e.data !== "string") {
        const bytes = new Uint8Array(e.data);
        s.t.write(bytes, () => {
          if (s.ws !== ws || s.legacy) return;
          ack += bytes.length;
          if (ack >= 32768) { control(s,{ack}); ack = 0; }
        });
        return;
      }
      const msg = JSON.parse(e.data);
      if (msg.ready) {
        clearTimeout(deadline);
        s.ready = true;
        s.tries = 0;
        s.legacy = !!msg.legacy;
        s.engine = s.legacy ? "Legacy agent" : msg.engine + " · Binary";
        s.status = "Connected";
        s.note = s.legacy ? "Update the node agent for dynamic sizing and direct terminal traffic." : "";
        if (s === active) { fit(); s.t.focus(); ping(s); }
      } else if (msg.pong === s.seq) {
        const ms = Math.round(performance.now()-s.sent);
        s.sent = 0;
        s.latency = (s.legacy ? "Panel" : "Node") + " · " + ms + " ms · " +
          (ms < 100 ? "Good" : ms < 250 ? "Fair" : "High delay");
      }
      draw(s);
    };
    ws.onclose = e => {
      clearTimeout(deadline);
      if (s.ws !== ws || !tabs.has(s) || leaving) return;
      s.ready = false;
      s.latency = "";
      s.status = [1000,1005].includes(e.code) ? "Shell closed" : "Disconnected";
      if ([1006,1012,1013,4012].includes(e.code) && s.tries < 5) {
        const delay = 2 ** s.tries++;
        s.status = "New shell in " + delay + "s";
        s.timer = setTimeout(() => connect(s), delay*1000);
      }
      s.note = "Reconnecting starts a new shell. Commands are never replayed.";
      draw(s);
    };
  }
  function activate(s) {
    active = s;
    for (const item of tabs) {
      item.el.hidden = item !== s;
      item.tab.classList.toggle("active", item === s);
      item.label.setAttribute("aria-pressed",String(item === s));
    }
    s.tab.scrollIntoView({block:"nearest",inline:"nearest"});
    fit();
    s.t.focus();
    draw(s);
    ping(s);
  }
  function remove(s) {
    tabs.delete(s);
    clearTimeout(s.timer);
    s.ws?.close();
    s.t.dispose();
    s.el.remove();
    s.tab.remove();
    if (leaving) return;
    if (active === s) activate([...tabs].at(-1));
    else draw(active);
  }
  function input(s, bytes) {
    if (!live(s)) return;
    if (s.ws.bufferedAmount + bytes.length > 524288) {
      s.note = "Input buffer full. Wait for the connection to catch up, then try again.";
      draw(s);
      return;
    }
    for (let i=0; i<bytes.length; i+=16384) s.ws.send(bytes.subarray(i,i+16384));
  }
  function add() {
    if (tabs.size >= 6) return;
    const el = document.createElement("div"), tab = document.createElement("div");
    el.className = "shell";
    $("view").append(el);
    tab.className = "tab";
    const label = document.createElement("button"), close = document.createElement("button");
    label.textContent = "Shell " + ++count;
    close.textContent = "×";
    close.setAttribute("aria-label","Close " + label.textContent);
    tab.append(label,close);
    $("new").before(tab);
    const t = new Terminal({
      cols:80, rows:24, fontSize:innerWidth < 670 ? 13 : 15, lineHeight:1.18,
      fontFamily:'Consolas, "Liberation Mono", monospace',cursorBlink:true,
      scrollback:5000, smoothScrollDuration:matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 70,
      theme:{background:"#080e18",foreground:"#dce7fa",cursor:"#65edd2",
        selectionBackground:"#355581",green:"#67e4af",blue:"#81baff",red:"#ff858f"}
    });
    const s = {t,el,tab,label,seq:0,tries:0,fit:new FitAddon.FitAddon()};
    tabs.add(s);
    label.onclick = () => activate(s);
    close.onclick = () => {
      if (tabs.size === 1) { s.note = "Close the browser tab to exit the last shell."; draw(s); return; }
      if (!live(s) || confirm("Close " + label.textContent + " and end its session?")) remove(s);
    };
    t.loadAddon(s.fit);
    t.open(el);
    t.onData(data => input(s,encoder.encode(data)));
    t.onBinary(data => input(s,Uint8Array.from(data,c=>c.charCodeAt(0))));
    el.onclick = () => t.focus();
    activate(s);
    connect(s);
  }
  // Software WebGL can be much slower than the DOM renderer. The optional
  // addon never blocks the connection and can be switched off per shell.
  let webgl;
  function disableGpu(s) {
    const previous = s.gpu;
    s.gpu = null;
    previous?.dispose();
    if (tabs.has(s)) { s.t.refresh(0,s.t.rows-1); draw(s); }
  }
  $("gpu").onclick = async () => {
    const s = active;
    if (s.gpu) { s.note = ""; return disableGpu(s); }
    s.loadingGpu = true;
    draw(s);
    try {
      if (!webgl) webgl = new Promise((resolve,reject) => {
        const script = document.createElement("script");
        script.src = "/xterm-addon-webgl/lib/addon-webgl.js";
        script.onload = resolve;
        script.onerror = () => { webgl = null; reject(new Error("GPU addon unavailable")); };
        document.head.appendChild(script);
      });
      await webgl;
      if (!tabs.has(s) || active !== s) return;
      const gpu = new WebglAddon.WebglAddon();
      gpu.onContextLoss(() => disableGpu(s));
      s.t.loadAddon(gpu);
      s.gpu = gpu;
      s.note = "If scrolling slows down, switch GPU off.";
    } catch {
      s.note = "WebGL unavailable. Using the standard renderer.";
    } finally {
      s.loadingGpu = false;
      draw(s);
    }
  };
  $("new").onclick = add;
  $("clear").onclick = () => { active.t.clear(); active.t.focus(); };
  $("retry").onclick = () => { active.tries = 0; connect(active); };
  $("copy").onclick = async () => {
    const s = active, text = s.t.getSelection();
    try {
      if (text) await navigator.clipboard.writeText(text);
      s.note = text ? "Selection copied." : "Select terminal text first.";
    } catch { s.note = "Clipboard unavailable. Try Ctrl+Shift+C."; }
    draw(s);
  };
  $("paste").onclick = async () => {
    const s = active, ws = s.ws;
    try {
      const text = await navigator.clipboard.readText();
      if (s === active && s.ws === ws && live(s) &&
          (!/[\r\n]/.test(text) || confirm("Paste multiple lines? This may run commands."))) s.t.paste(text);
    } catch { s.note = "Clipboard unavailable. Try Ctrl+Shift+V."; draw(s); }
    s.t.focus();
  };
  $("full").hidden = !document.fullscreenEnabled;
  $("full").onclick = () => document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen();
  document.onfullscreenchange = () => { $("full").textContent = document.fullscreenElement ? "Exit fullscreen" : "Fullscreen"; fit(); };
  const observer = new ResizeObserver(fit);
  observer.observe($("view"));
  async function refresh() {
    if (leaving || document.hidden || !live(active) || Date.now()-lastRefresh<240000) return;
    lastRefresh = Date.now();
    try {
      const response = await fetch("/api/auth/me",{cache:"no-store",credentials:"same-origin"});
      if ([401,403].includes(response.status)) for (const s of tabs) s.ws.close(4001,"Sign in again");
    } catch { /* retry after connectivity returns */ }
  }
  const heartbeat = setInterval(() => {
    if (!document.hidden) { ping(active); refresh(); }
  },5000);
  document.onvisibilitychange = () => {
    if (!document.hidden) { active.sent=0; ping(active); fit(); refresh(); }
  };
  window.addEventListener("pagehide", () => {
    leaving = true;
    clearInterval(heartbeat);
    observer.disconnect();
    for (const s of tabs) remove(s);
  },{once:true});
  window.addEventListener("pageshow",e => { if (e.persisted) location.reload(); });
  add();
})();
