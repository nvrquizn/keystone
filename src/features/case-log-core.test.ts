import test from "node:test";
import assert from "node:assert/strict";
import { groupCase, collectCases, formatCase } from "./case-log-core.js";
import type { AuditEntry } from "./moderation-workflow.js";
const warn: AuditEntry={id:"w",groupId:"w",targetId:"user",targetUsername:"example",actorId:"staff",action:"warning",reason:"Targeted hostility",outcome:"succeeded",at:1000,expiresAt:10000000,dmDelivered:true};
const timeout: AuditEntry={...warn,id:"t",groupId:undefined,action:"timeout",reason:"targeted  hostility",at:300000,durationMs:10800000,expiresAt:11100000};
test("same target and reason group within ten minutes",()=>{
  assert.equal(groupCase([warn],timeout),"w");
  assert.equal(groupCase([warn],{...timeout,at:601000}),"w");
  assert.equal(groupCase([warn],{...timeout,at:601001}),"t");
});
test("different incidents, targets, staff, failed or duplicate actions remain separate",()=>{
  for (const item of [{...timeout,targetId:"other"},{...timeout,reason:"Other"},{...timeout,actorId:"other"},{...timeout,incident:"new"},{...timeout,outcome:"failed" as const},{...timeout,action:"warning"},{...timeout,action:"dm"}]) assert.equal(groupCase([warn],item),"t");
  assert.equal(groupCase([{...warn,incident:"x"}],{...timeout,actorId:"other",incident:"x"}),"w");
  assert.equal(groupCase([warn,{...timeout,groupId:"w"}],{...timeout,id:"second"}),"second");
});
test("case output identifies actions, expirations and delivery",()=>{
  const c=collectCases([warn,{...timeout,groupId:"w",dmDelivered:false}]);
  assert.equal(c.size,1);
  const formatted=formatCase(c.get("w")!);
  assert.match(formatted,/Punishment: Warn \+ 3h Timeout/);
  assert.match(formatted,/Warn expires:/);
  assert.match(formatted,/3h Timeout expires:/);
  assert.match(formatted,/Full delivery not confirmed/);
});
