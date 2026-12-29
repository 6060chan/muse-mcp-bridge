import {test} from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import worker from "./worker.js";

function env() {
  const db = new DatabaseSync(":memory:");
  const prepare = sql => {
    const bound = args => ({
      first: async () => db.prepare(sql).get(...args) ?? null,
      all: async () => ({results: db.prepare(sql).all(...args)}),
      run: async () => db.prepare(sql).run(...args),
    });
    return { ...bound([]), bind: (...args) => bound(args) };
  };
  const DB = {prepare, batch: async stmts => { for (const st of stmts) await st.run(); }};
  return { db, DB, PENDING_PUBLIC_ENABLED:"true", PENDING_WAKE_LIMITER:{limit: async()=>({success:true})}, TOKENS: "codex:codex-test-only-00001,muse:muse-test-only-000001,other:other-test-only-00001", PENDING_PROBE_TOKENS:"muse:muse-probe-test-00001,other:other-probe-test-0001" };
}
const CODEX="codex-test-only-00001", MUSE="muse-test-only-000001", PROBE="muse-probe-test-00001", OTHER="other-probe-test-0001";
function req(path, token, method="GET", body) {
  return new Request("https://local.test"+path, {method, headers:token?{"Authorization":"Bearer "+token,"Content-Type":"application/json"}:{}, ...(body?{body:JSON.stringify(body)}:{})});
}
let e;
async function rpc(token,name,args={}) {
  const r=await worker.fetch(req("/mcp",token,"POST",{jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}}),e);
  assert.equal(r.status,200);
  const res=(await r.json()).result;
  assert.equal(res.isError,false);
  return JSON.parse(res.content[0].text);
}
async function probe(token=PROBE,path="/pending") {
  const r=await worker.fetch(req(path,token),e);
  assert.equal(r.status,200);
  assert.equal(r.headers.get("cache-control"),"no-store");
  const j=await r.json();
  assert.deepEqual(Object.keys(j),["pending"]);
  return j.pending;
}
test("read-only detector honors authorization, recipient, ready time and lease, leaving queue unchanged",async()=>{
  e=env();
  // Initialize existing MCP schema just as deployed.
  await rpc(CODEX,"list_tasks");
  assert.equal(await probe(),false);
  async function wake(path="/wake", env=e) {
    const r=await worker.fetch(req(path),env);
    assert.equal(r.status,200);
    assert.equal(r.headers.get("cache-control"),"no-store");
    const j=await r.json(); assert.deepEqual(Object.keys(j),["pending"]);
    return j.pending;
  }
  assert.equal(await wake(),false);
  assert.equal((await worker.fetch(req("/wake",null,"POST"),e)).status,405);
  assert.equal((await worker.fetch(req("/wake"),{...e,PENDING_PUBLIC_ENABLED:"false"})).status,404);
  assert.equal((await worker.fetch(req("/wake"),{...e,PENDING_WAKE_LIMITER:null})).status,503);
  const limited=await worker.fetch(req("/wake"),{...e,PENDING_WAKE_LIMITER:{limit:async()=>({success:false})}});
  assert.equal(limited.status,429); assert.equal(limited.headers.get("retry-after"),"60");
  for(const token of [null,"bad",CODEX,MUSE]) assert.equal((await worker.fetch(req("/pending",token),e)).status,401);
  assert.equal((await worker.fetch(req("/pending",PROBE,"POST"),e)).status,405);
  assert.equal((await worker.fetch(req("/mcp",PROBE,"POST",{jsonrpc:"2.0",id:1,method:"tools/list"}),e)).status,401);
  const future=await rpc(CODEX,"post_task",{to:"muse",kind:"research",not_before:"2099-01-01T00:00:00Z",payload:{secret:"never in detector"},key:"future"});
  const other=await rpc(CODEX,"post_task",{to:"other",kind:"research",key:"other"});
  assert.equal(await probe(),false); assert.equal(await probe(OTHER),true);
  assert.equal(await probe(PROBE,"/pending?to=other"),false); assert.equal(await wake("/wake?to=other"),false);
  const task=await rpc(CODEX,"post_task",{to:"muse",kind:"research",key:"ready",payload:{text:"not exposed"}});
  const before=e.db.prepare("SELECT status,attempts,updated_at FROM tasks WHERE id=?").get(task.task.id);
  assert.equal(await probe(),true); assert.equal(await probe(),true); assert.equal(await wake(),true);
  assert.deepEqual(e.db.prepare("SELECT status,attempts,updated_at FROM tasks WHERE id=?").get(task.task.id),before);
  const leased=await rpc(MUSE,"claim_task"); assert.equal(leased.task.id,task.task.id);
  assert.equal(await probe(),false); assert.equal(await wake(),false);
  e.db.prepare("UPDATE tasks SET lease_until=? WHERE id=?").run(Date.now()/1000-5,task.task.id);
  assert.equal(await probe(),true); assert.equal(await wake(),true);
  await rpc(MUSE,"complete_task",{id:task.task.id,result:"ok"});
  assert.equal(await probe(),false); assert.equal(await wake(),false);
  assert.equal(await probe(OTHER),true);
  const broken={...e,DB:{prepare(){throw Error("database unavailable")}}};
  const bad=await worker.fetch(req("/pending",PROBE),broken);
  assert.equal(bad.status,503); assert.deepEqual(await bad.json(),{error:"temporarily unavailable"});
  const overlap={...e,PENDING_PROBE_TOKENS:"muse:"+MUSE};
  assert.equal((await worker.fetch(req("/pending",MUSE),overlap)).status,401);
  assert.equal((await worker.fetch(req("/mcp",MUSE,"POST",{jsonrpc:"2.0",id:1,method:"tools/list"}),overlap)).status,200);
});
