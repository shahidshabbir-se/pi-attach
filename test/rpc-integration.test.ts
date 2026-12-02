import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inheritEnvironment } from '../src/environment.ts';
import { createRpcLauncher } from "../src/rpc-child.ts";
import type { ChildEvent, Task } from "../src/tasks.ts";

test("RPC subprocess streams activity, settles and exits", { timeout: 5000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-rpc-test-"));
  const script = join(dir, "child.cjs");
  writeFileSync(script, `
    const readline = require('node:readline');
    const send = x => console.log(JSON.stringify(x));
    readline.createInterface({input:process.stdin}).on('line', line => {
      const x = JSON.parse(line);
      if(x.type === 'get_session_stats') send({type:'response',id:x.id,success:true,data:{sessionFile:'/tmp/child.jsonl',tokens:{input:5}}});
      if(x.type === 'get_state') send({type:'response',id:x.id,success:true,data:{isStreaming:false,pendingMessageCount:0}});
      if(x.type === 'prompt') {
        send({type:'response',id:x.id,success:true,data:{disposition:'started'}});
        send({type:'message_start',message:{role:'assistant'}});
        send({type:'message_update',assistantMessageEvent:{type:'text_delta',contentIndex:0,delta:'found '}});
        send({type:'message_update',assistantMessageEvent:{type:'text_delta',contentIndex:0,delta:'it'}});
        send({type:'tool_execution_start',toolName:'read',toolCallId:'one',args:{path:'a.ts'}});
      }
      if(x.type === 'steer') {
        send({type:'response',id:x.id,success:true});
        send({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'found it'}]}});
        send({type:'agent_settled',aborted:false});
      }
      if(x.type === 'get_last_assistant_text') send({type:'response',id:x.id,success:true,data:{text:'found it'}});
    });
  `);
  const task: Task = {id:'test',agent:'general',title:'Find it',prompt:'Find it',state:'running',createdAt:0,transcript:[]};
  const events: ChildEvent[] = [];
  try {
    const outcome = await new Promise<ChildEvent>((resolve) => {
      let handle: ReturnType<ReturnType<typeof createRpcLauncher>['launch']>;
      handle = createRpcLauncher({invocation:{command:process.execPath,args:[script]}}).launch({
        task, agent:{name:'general',description:'',systemPrompt:'test',extensions:'inherit',source:'builtin'},
        environment: inheritEnvironment(dir), limits: {}, sessionDir:join(dir,'sessions'), emit(event) {
          events.push(event);
          if(event.kind === 'transcript' && event.item.kind === 'tool') void handle.steer!('Check tests');
          if(event.kind === 'settled' || event.kind === 'failed') resolve(event);
        },
      });
    });
    assert.equal(outcome.kind, 'settled');
    if (outcome.kind === 'settled') assert.equal(outcome.answer, 'found it');
    assert.ok(events.some(e => e.kind === 'transcript' && e.item.text === 'read a.ts'));
    assert.ok(events.some(e => e.kind === 'assistantDelta' && e.delta === 'found '));
    assert.ok(events.some(e => e.kind === 'assistantFinal' && e.text === 'found it'));
    assert.ok(events.some(e => e.kind === 'started' && e.sessionFile === '/tmp/child.jsonl'));
  } finally { rmSync(dir, {recursive:true,force:true}); }
});

async function runDialogChild(answer: string, onDialog: (request: any, agent: string) => Promise<any>) {
  const dir = mkdtempSync(join(tmpdir(), "pi-rpc-dialog-"));
  const script = join(dir, "child.cjs");
  writeFileSync(script, `
    const readline = require('node:readline');
    const send = x => console.log(JSON.stringify(x));
    readline.createInterface({input:process.stdin}).on('line', line => {
      const x = JSON.parse(line);
      if(x.type === 'get_session_stats') send({type:'response',id:x.id,success:true,data:{}});
      if(x.type === 'get_state') send({type:'response',id:x.id,success:true,data:{isStreaming:false,pendingMessageCount:0}});
      if(x.type === 'prompt') {
        send({type:'response',id:x.id,success:true,data:{disposition:'started'}});
        send({type:'extension_ui_request',id:'dialog-1',method:'confirm',title:'Allow this command?',message:'rm -rf build'});
      }
      if(x.type === 'extension_ui_response') {
        send({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'answer:'+JSON.stringify(x)}]}});
        send({type:'agent_settled',aborted:false});
      }
      if(x.type === 'get_last_assistant_text') send({type:'response',id:x.id,success:true,data:{text:'${answer}'}});
    });
  `);
  const task: Task = {id:'test',agent:'general',title:'Dialog',prompt:'Dialog',state:'running',createdAt:0,transcript:[]};
  const outcome = await new Promise<any>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('dialog timeout')), 4000);
    createRpcLauncher({invocation:{command:process.execPath,args:[script]}, onDialog}).launch({
      task, agent:{name:'general',description:'',systemPrompt:'t',extensions:'inherit',source:'builtin'},
      environment: inheritEnvironment(dir), limits: {}, sessionDir:join(dir,'sessions'), emit(event) {
        if(event.kind === 'settled' || event.kind === 'failed') { clearTimeout(timer); resolve({ event, dir }); }
      },
    });
  });
  return outcome;
}

test("a child dialog reaches the Parent and its answer returns to that child", { timeout: 8000 }, async () => {
  const seen: any[] = [];
  const { event, dir } = await runDialogChild('dialog-answered', async (request, agent) => {
    seen.push({ request, agent });
    return { confirmed: true };
  });
  rmSync(dir, { recursive: true, force: true });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].request.method, 'confirm');
  assert.equal(seen[0].request.title, 'Allow this command?');
  assert.equal(seen[0].agent, 'general');
  assert.equal(event.kind, 'settled');
  assert.match(event.answer, /dialog-answered/);
});

test("cancelling a child dialog answers it instead of stopping the Task", { timeout: 8000 }, async () => {
  const { event, dir } = await runDialogChild('dialog-answered', async () => ({ cancelled: true }));
  rmSync(dir, { recursive: true, force: true });
  assert.equal(event.kind, 'settled');
});
