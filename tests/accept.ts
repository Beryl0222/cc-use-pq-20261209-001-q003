import assert from "node:assert/strict";
import { execFileSync,spawnSync } from "node:child_process";
import { appendFile,readFile,writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { temp } from "./fixtures.js";

const cli=fileURLToPath(new URL("../src/cli.js",import.meta.url));
const catalog=["--catalog","samples/catalog.json"];
const run=(...args:string[])=>JSON.parse(execFileSync(process.execPath,[cli,...args],{encoding:"utf8"}));

await temp(async dir=>{
  assert.ok(run("--help").commands.includes("reconcile"));
  const file=join(dir,"exchange");
  const proof=join(dir,"certificate");
  const options=[...catalog,"--file",file];
  const encoded=run("encode",...catalog,"--material","samples/material.json","--output",file);
  assert.equal(encoded.records,3);
  assert.equal(encoded.bytes,(await readFile(file)).length);
  const parsed=run("inspect",...options,"--chunk","1");
  assert.equal(parsed.summary[0].received,2);
  assert.equal(parsed.summary[0].available,7);
  const read=run("compare",...options,"--widths","1,43,2456");
  assert.equal(read.match,true);
  assert.equal(new Set(read.results.map((entry:{fingerprint:string})=>entry.fingerprint)).size,1);
  const works=run("site",...options,"--id","sun");
  assert.equal(works.waiting[0].pending,2);
  const material=run("book",...options,"--source","donor","--sku","Myths","--language","zh");
  assert.equal(material.evidence[0].raw,"山谷 &amp; 河流");
  const planned=run("plan",...options,"--demand","samples/demand.json");
  assert.equal(planned[0].proposed.reduce((sum:number,row:{copies:number})=>sum+row.copies,0),5);
  const tally=run("reconcile",...options,"--tally","samples/tally.json");
  assert.equal(tally.totals.matched,1);
  const cert=run("certify",...options,"--selection","samples/selection.json","--save",proof);
  assert.equal(cert.evidence.length,4);
  const matched=run("verify",...options,"--certificate",proof);
  assert.equal(matched.seal,cert.seal);
  // 同一确认换新批次编号重发不多扣，重叠份额交复核且可独立复查
  const resent=join(dir,"resent.json");
  const expanded=JSON.parse(await readFile("samples/material.json","utf8")) as unknown[];
  expanded.push({source:"donor",id:"Reconfirm",date:"2026-12-04",edition:3,cancelled:false,entries:[
    {kind:"receive",sku:"Myths",language:"zh",site:"sun",ticket:"First",copies:2},
    {kind:"receive",sku:"Myths",language:"zh",site:"sun",ticket:"First",copies:5},
  ]});
  await writeFile(resent,JSON.stringify(expanded));
  const second=join(dir,"exchange2");
  run("encode",...catalog,"--material",resent,"--output",second);
  const options2=[...catalog,"--file",second];
  const reviewed=run("inspect",...options2,"--chunk","1");
  assert.deepEqual(reviewed.review,{disputes:1,parked:3});
  const queue=run("disputes",...options2);
  assert.equal(queue.length,1);
  assert.equal(queue[0].kept,2);
  assert.equal(queue[0].confirmed,4);
  const voucher=run("ticket",...options2,"--source","donor","--id","First");
  assert.deepEqual(voucher.entry.actions.map((row:{applied:number})=>row.applied),[2,1,0,2]);
  assert.equal(voucher.evidence.length,5);
  const reread=run("compare",...options2,"--widths","1,64,4096");
  assert.equal(reread.match,true);
  const page=run("receipts",...options2,"--after","3","--limit","1");
  assert.equal(page.page[0].entries.filter((row:{outcome:string})=>row.outcome!=="applied").length,2);
  await appendFile(file,"<batch id='broken");
  const denied=spawnSync(process.execPath,[cli,"inspect",...options],{encoding:"utf8"});
  assert.equal(denied.status,2);
  assert.equal(JSON.parse(denied.stderr).code,"truncated");
  const salvaged=run("inspect",...options,"--partial","yes");
  assert.equal(salvaged.fault.code,"truncated");
  assert.equal(salvaged.committed,parsed.committed);
  assert.equal(salvaged.reservations.partial,1);
  console.log("材料流、库存、投放、盘点、重发与冲突复核、原件证明和截断诊断均已通过");
});
