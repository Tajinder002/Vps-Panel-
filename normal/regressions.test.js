const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const source = fs.readFileSync(__dirname + "/index.js","utf8");
const guest = {vmid:1, status:"stopped", mem:512*2**20};
const capacity = vm.runInNewContext("(" + source.slice(source.indexOf("function capacity("),
  source.indexOf("async function lock(")) + ")", {
  active: () => ({host:{protocol:4,maxdisk:100*2**30,freeDisk:80*2**30,
    maxmem:8192*2**20,freeRam:1024*2**20,cpus:4},items:[guest]}),
  pending:()=>false, all:()=>[], get:()=>({vmid:1,lxd:'{"memory":4096,"disk":5,"cores":1}'})
});
const checkRam = memory => capacity({id:1,enabled:true,caps:"{}"},{memory,cores:1,disk:5},1).error;
assert.match(checkRam(1536),/available 1024/);
guest.status="running";
assert.equal(checkRam(1536),"");
assert.match(checkRam(1537),/available 1536/);

const ui = fs.readFileSync(__dirname + "/../public/assets/normal.js","utf8");
const image = {options:[]}, create = {}, save = {}, template = {};
const controls = {"#templateOnly":template,"#saveNormal":save,"button[type=submit]":create,"#osAvailability":{}};
const form = {isConnected:true,querySelectorAll:()=>[],addEventListener(){},querySelector:k=>controls[k],
  elements:{image,cores:{},memory:{},disk:{},nodeId:{}}};
let refresh;
const deploy = vm.runInNewContext(ui + "\nNormal.deploy", {
  esc:String, document:{hidden:false}, URLSearchParams, location:{search:""}, clearTimeout(){},
  setTimeout(fn){refresh=fn;}, $:k=>k==="#normalDeploy"?form:{previousElementSibling:{querySelectorAll:()=>[]}},
  api:async()=>({nodes:[{id:1,kind:"normal",enabled:true,name:"Test"}],
    templates:[],users:[],images:["ubuntu:24.04"]})
});
(async()=>{
  await deploy({});
  await refresh();
  assert.ok(create.disabled && save.disabled);
  image.value="ubuntu:24.04";
  image.onchange();
  assert.ok(!create.disabled && !save.disabled);
  template.checked=true;
  image.onchange();
  assert.ok(create.disabled && !save.disabled);
  image.value="";
  image.onchange();
  assert.ok(create.disabled && save.disabled);
  console.log("PASS RAM accounting and OS selection");
})();

(async()=>{
  const box = {}, response = {spec:{image:"images:debian/12"}, images:[]};
  const manage = vm.runInNewContext(ui + "\nNormal.manage", {
    api:async()=>response, state:{user:{role:"admin"}}, esc:String,
    $:key=>key==="#normalManage"?box:{}
  });
  await manage(1,true);
  assert.match(box.innerHTML,/No OS images available/);
  assert.doesNotMatch(box.innerHTML,/Erase and reinstall/);
  response.images.push("ubuntu:24.04");
  await manage(1,true);
  assert.match(box.innerHTML,/option value=""[^>]*>Current OS unavailable/);
  console.log("PASS reinstall image fallback");
})();

const wasm = new WebAssembly.Instance(new WebAssembly.Module(fs.readFileSync(__dirname + "/../public/assets/charts.wasm"))).exports;
for (const n of [227,720,16384]) {
  const values = new Float64Array(wasm.memory.buffer,wasm.values(),n);
  values.fill(1);
  values[42]=100;
  values[43]=0;
  const count=wasm.select(n);
  const indices=Array.from(new Uint32Array(wasm.memory.buffer,wasm.indices(),count));
  assert.ok(count <= 226 && indices.includes(42) && indices.includes(43));
  assert.ok(indices.every((index,i)=>!i || indices[i-1]<index));
  assert.equal(indices[0],0);
  assert.equal(indices.at(-1),n-1);
}
assert.equal(wasm.select(16385),0);
console.log("PASS chart downsampling boundaries and extrema");
