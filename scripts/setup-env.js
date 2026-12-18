const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const readline = require("node:readline");
const { parseArgs } = require("node:util");
const root = path.resolve(__dirname, "..");
const file = path.join(root, ".env");
const modes = {
  direct: { HOST: "0.0.0.0", TRUST_PROXY: "0", COOKIE_SECURE: "auto" },
  proxy: { HOST: "127.0.0.1", TRUST_PROXY: "1", COOKIE_SECURE: "true" },
  local: { HOST: "127.0.0.1", TRUST_PROXY: "0", COOKIE_SECURE: "auto" },
};

function domainName(input) {
  if (!input) return "";
  const host = input.toLowerCase().replace(/^https:\/\//, "").replace(/\/$/, "");
  if (host.length > 253 || !host.includes(".") ||
      !host.split(".").every(x => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(x)))
    throw new Error("Enter a hostname such as panel.example.com, without a port or path.");
  return host;
}

async function setup() {
  if (fs.existsSync(file)) {
    const config = require("dotenv").parse(fs.readFileSync(file));
    if ([config.SESSION_SECRET,config.ENCRYPTION_KEY].some(x=>!x || x.length<32 || /^(REPLACE_WITH|YOUR_)/.test(x)) ||
        config.SESSION_SECRET === config.ENCRYPTION_KEY)
      throw new Error("Existing .env left untouched. Check both secrets or restore the original file.");
    console.log("Existing .env preserved. No settings or keys changed.");
    return;
  }
  if (fs.existsSync(path.join(root,"data","atyro.sqlite")))
    throw new Error("Existing database found. Restore the matching .env from backup.");

  const {values} = parseArgs({options: {
    mode:{type:"string"}, port:{type:"string"}, domain:{type:"string"},
  }});
  let text = fs.readFileSync(path.join(root,".env.example"),"utf8");
  const defaults = require("dotenv").parse(text);
  const defaultPort = defaults.PORT || "3000";
  let {mode,port,domain} = values;
  if (defaults.SETUP_MODE && defaults.SETUP_MODE !== "ask") mode ??= defaults.SETUP_MODE;
  // This preference is only used to generate a new configuration.
  text = text.replace(/^SETUP_MODE=.*\r?\n/m, "");
  if (!mode && process.stdin.isTTY) {
    const rl = readline.createInterface({input:process.stdin,output:process.stdout});
    const answers = rl[Symbol.asyncIterator]();
    async function ask(prompt) {
      process.stdout.write(prompt);
      const answer = await answers.next();
      if (answer.done) throw new Error("Setup cancelled.");
      return answer.value.trim();
    }
    try {
      console.log("1. Direct VPS IP (HTTP on all IPv4 interfaces)\n2. HTTPS reverse proxy on this host\n3. Localhost only");
      const number = (await ask("Installation type [3]: ")) || "3";
      mode = {"1":"direct","2":"proxy","3":"local"}[number];
      if (!Object.hasOwn(modes,mode)) throw new Error("Choose 1, 2 or 3.");
      port ??= (await ask("Panel port ["+defaultPort+"]: ")) || defaultPort;
      if (mode === "proxy") domain ??= await ask("Public domain (optional): ");
    } finally { rl.close(); }
  }
  mode ??= "local";
  port ??= defaultPort;
  if (!Object.hasOwn(modes,mode)) throw new Error("Choose direct, proxy or local.");
  if (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port)>65535)
    throw new Error("Port must be an integer from 1 to 65535.");
  if (domain && mode !== "proxy") throw new Error("--domain requires --mode proxy.");
  const host = domainName(domain);
  const config = {
    ...modes[mode], PORT:port,
    SESSION_SECRET:crypto.randomBytes(32).toString("hex"),
    ENCRYPTION_KEY:crypto.randomBytes(32).toString("hex"),
    DISCORD_REDIRECT_URI:(host ? "https://"+host : "http://localhost:"+port)+"/api/auth/discord/callback",
  };
  for (const [key,value] of Object.entries(config)) {
    const line = new RegExp("^"+key+"=.*$","gm");
    if (text.match(line)?.length !== 1) throw new Error("Check "+key+" in .env.example.");
    text = text.replace(line,()=>key+"="+value);
  }
  fs.writeFileSync(file,text,{flag:"wx",mode:0o600});
  console.log("Created private .env for "+mode+" on "+config.HOST+":"+port+".");
  if (mode==="direct") console.log("HTTP only. Restrict access to trusted networks before starting.");
  if (mode==="proxy") console.log("Forward HTTPS and WebSockets to http://127.0.0.1:"+port+" through one trusted proxy.");
  console.log("Run npm start and follow the terminal instructions.");
}
setup().catch(err=>{ console.error(err.message); process.exitCode=1; });
