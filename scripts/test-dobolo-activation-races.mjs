// Concurrency checks for Dobolo activating as it is chosen. Clones the local
// schema (with migrations applied) into a disposable database for each run;
// never writes to the application's local database.
import { spawn } from "node:child_process";
import assert from "node:assert/strict";

const container = process.env.SUPABASE_DB_CONTAINER ?? "supabase_db_ourmu-app";
const database = `ourmu_dobolo_race_${process.pid}`;
const id = (suffix) => `cd000000-0000-4000-8000-000000000${suffix}`;
const admin = id("001");
const agreement = id("010");
const target = id("101");
const source = id("102");
const partners = Array.from({ length: 8 }, (_, index) => ({
  profile: id(`3${String(index).padStart(2, "0")}`),
  investment: id(`4${String(index).padStart(2, "0")}`),
}));

function run(args, input = "", pipeFrom) {
  return new Promise((resolve, reject) => {
    const proc = spawn("docker", ["exec", "-i", container, ...args]);
    let output = "";
    if (pipeFrom) pipeFrom.stdout.pipe(proc.stdin);
    proc.stdout.on("data", (chunk) => { output += chunk; });
    proc.stderr.on("data", (chunk) => { output += chunk; });
    proc.on("error", reject);
    proc.on("close", (code) => resolve({ code, output }));
    if (!pipeFrom) proc.stdin.end(input);
  });
}
const query = (sql) => run(["psql", "-U", "postgres", "-d", database, "-At", "-v", "ON_ERROR_STOP=1"], sql);
async function successful(sql) {
  const result = await query(sql);
  assert.equal(result.code, 0, result.output);
  return result.output.trim();
}
const choose = ({ profile, investment }) =>
  `select public.submit_maturity_instruction('${profile}','${investment}','reinvest_all','${target}',null,true,false,
    gen_random_uuid(),'race','\\x05',null,false,'${agreement}','actual',2500);`;
const outcomes = () => successful(`select count(*) filter (where status='fulfilled')||'/'||count(*) filter (where status='requested' and needs_resolution)
  from public.maturity_instructions;`);

const created = await run(["createdb", "-U", "supabase_admin", "-O", "postgres", "-T", "template0", database]);
assert.equal(created.code, 0, created.output);
try {
  const dump = spawn("docker", ["exec", container, "pg_dump", "-U", "supabase_admin", "-d", "postgres",
    "--schema=public", "--schema=private", "--schema=auth", "--schema=extensions",
    "--no-publications", "--no-subscriptions"]);
  const restored = await run(["psql", "-U", "supabase_admin", "-d", database, "-q"], "", dump);
  assert.equal(restored.code, 0, restored.output);

  // Room for exactly three reinvestments of UGX 1,250,000.
  await successful(`
    insert into auth.users(id,email) values ('${admin}','dobolo-race-admin@test.local')
      ${partners.map((p, i) => `,('${p.profile}','dobolo-race-${i}@test.local')`).join("")};
    insert into public.profiles(id,role,access_status,legal_name,email,phone,kyc_status) values
      ('${admin}','admin','active','Race Admin','dobolo-race-admin@test.local','+256700000500','verified')
      ${partners.map((p, i) => `,('${p.profile}','investor','active','Race Partner ${i}','dobolo-race-${i}@test.local','+25670000060${i}','verified')`).join("")};
    insert into public.agreement_versions(id,version,title,template_markdown,content_hash,is_legally_approved,approved_by,approved_at,published_at)
      values('${agreement}','race','Race Agreement','Terms',repeat('d',64),true,'${admin}',now(),now());
    insert into public.investment_cycles(id,name,opens_at,closes_at,maturity_date,capacity_ugx,unit_price_ugx,projected_return_bps,status,agreement_version_id,created_by,record_origin) values
      ('${target}','Race Open',now()-interval '1 day',now()+interval '10 days',(date_trunc('month',now()+interval '6 months')+interval '1 month - 1 day')::date,3750000,125000,3000,'open','${agreement}','${admin}','portal'),
      ('${source}','Race Source',now()-interval '300 days',now()-interval '290 days',(date_trunc('month',current_date)-interval '1 day')::date,500000000,125000,3000,'closed','${agreement}','${admin}','portal');
    insert into public.investments(id,investor_id,cycle_id,unit_price_ugx,principal_ugx,projected_return_bps,projected_return_ugx,projected_value_ugx,maturity_date,status,record_origin,activated_at,matured_at)
      select v.id::uuid,v.partner::uuid,c.id,125000,1000000,3000,300000,1300000,c.maturity_date,'matured','portal',now()-interval '250 days',now()
      from public.investment_cycles c, (values ${partners.map((p) => `('${p.investment}','${p.profile}')`).join(",")}) v(id,partner)
      where c.id='${source}';
    begin;
    select set_config('ourmu.recording_cycle_actual_return','on',true);
    update public.investment_cycles set actual_return_bps=2500,actual_return_recorded_at=now(),actual_return_recorded_by='${admin}',actual_return_revision=1 where id='${source}';
    commit;`);

  // Everyone chooses Dobolo into the same cycle at the same moment.
  const [twice, ...others] = partners;
  const results = await Promise.all(others.map((partner) => query(choose(partner))));
  for (const result of results) assert.equal(result.code, 0, result.output);
  assert.equal(await outcomes(), "3/4");
  assert.equal(await successful(`select sum(principal_ugx)::bigint from public.investments where cycle_id='${target}';`), "3750000");
  console.log("PASS: simultaneous partners neither deadlock nor exceed the cycle's capacity");

  // The same choice submitted from two tabs.
  await successful(`update public.investment_cycles set capacity_ugx=500000000 where id='${target}';`);
  const tabs = await Promise.all([query(choose(twice)), query(choose(twice))]);
  assert.equal(tabs.filter((tab) => tab.code === 0).length, 1, JSON.stringify(tabs));
  assert.match(tabs.find((tab) => tab.code !== 0).output, /can no longer be revised/);
  assert.equal(await successful(`select count(*) from public.investments where cycle_id='${target}' and investor_id='${twice.profile}';`), "1");
  console.log("PASS: one investment chosen twice at once reinvests once");
} finally {
  const dropped = await run(["dropdb", "-U", "supabase_admin", database]);
  assert.equal(dropped.code, 0, dropped.output);
}
