// 1.10.7 regression: a lost reply + restarted worker + missing history must still
// produce one simulated chrome.downloads.download call for an automatic job.
// Adapted from work/ace-kit/worker.test.mjs (2026-12-22 audit) for test/unit/.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const read = p => readFileSync(new URL('../../'+p, import.meta.url), 'utf8');
const helpers = read('test/unit/browser-downloads.test.mjs');
const fixture = helpers.slice(helpers.indexOf('const INTAKE_QUEUE_KEY'),helpers.indexOf("\ntest('"));
assert(fixture.includes('function harness('));
const harness = vm.runInNewContext(fixture+'\nharness',{
  SOURCE:read('src/auto-download-claims.js')+'\n'+read('src/background.js'),
  vm, console, URL, setImmediate, structuredClone, assert
});
const tab = read('src/content.js');
const start = tab.indexOf('  async function attemptDownload(');
const end = tab.indexOf('\n  }', start);
assert(start>0 && end>start);

async function simulate({auto, historyVisible}) {
  const local = new Map([['aceSettings',{options:{autoNew:true}}],
                         ['aceAutoNew',{version:2,since:1,done:{}}]]);
  const records = new Map();
  let worker=harness({local,records});
  const request={type:'ACE_AUTO_DOWNLOAD_CLAIM',mode:'new',
    items:[{taskId:'fixture',createdAt:1234,fingerprint:'|[]'}],assets:[]};
  if(auto) assert.equal((await worker.message(request)).claimed.length,1);
  let commands=0, downloads=0;
  async function sendMessage(msg) {
    const first=++commands===1;
    const pending=worker.message(msg);
    await worker.flush();
    const cb=worker.callbacks.shift();
    if(cb) {
      const id=100+(++downloads);
      cb.callback(id);
      worker.determine(id,msg.url);
      worker.complete(id,msg.filename,{url:msg.url});
    }
    const reply=await pending;
    if(first) {
      // A completed transfer, lost reply and worker recreation. A moved/removed
      // record in the second query cannot be adopted by findPriorDownload.
      if(!historyVisible) records.clear();
      worker=harness({local,records});
      throw new Error('fixture: channel closed after completion');
    }
    return reply;
  }
  const attempt=vm.runInNewContext('('+tab.slice(start,end+4)+')',{
    sendMessage, withConnectionTimeout:async p=>p, assertJobActive(){},
    waitForJob:async()=>{}, isContextInvalidated:()=>false
  });
  const reply=await attempt('https://fixture.invalid/file','fixture/song.wav',1,{auto});
  const reclaims=auto ? (await worker.message(request)).claimed.length : 0;
  return {commands,downloads,reply,reclaims};
}
test('lost reply + restarted worker + missing history: one automatic Chrome download call', async () => {
  const data=await simulate({auto:true,historyVisible:false});
  assert.equal(data.reclaims,0);
  assert.equal(data.downloads,1,'count calls to the simulated chrome.downloads.download');
  assert.equal(data.commands,1);
  assert.equal(data.reply.ok,false);
  assert.equal(data.reply.noFallback,true);
});
test('control: normal manual retry with retained history joins the completed file', async () => {
  const data=await simulate({auto:false,historyVisible:true});
  assert.equal(data.commands,2);
  assert.equal(data.downloads,1);
  assert.equal(data.reply.duplicateSkipped,true);
});
