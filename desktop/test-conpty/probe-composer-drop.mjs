#!/usr/bin/env node
// Measurement probe (not a pass/fail test): when a prompt.submit hook DROPS a submitted prompt, what
// does Claude Code's message box hold before, during and after the hook, with and without an Escape meanwhile? Offline: fake API, bwrap,
// no network, HOME=/tmp, dummy token. Run: node test-conpty/probe-composer-drop.mjs --no-auth --out <new dir>
// WHY a throwaway plugin instead of the bridge: the bridge only fills real queue items; this registers
// the same hook shape (session.start + $.http.fetch loopback) and walks a probe list.
import fs from 'node:fs';import path from 'node:path';import http from 'node:http';import {fileURLToPath} from 'node:url';import {fork,spawnSync} from 'node:child_process';
import {startFakeApi} from './fake-anthropic.mjs';
const self=fileURLToPath(import.meta.url),desktop=path.resolve(path.dirname(self),'..'),args=process.argv.slice(2),option=k=>args[args.indexOf(k)+1];
const out=path.resolve(option('--out'));
const cli=process.env.CLAUDE_CLI||(()=>{const d=path.join(process.env.HOME||'','.local/share/claude/versions');return path.join(d,fs.readdirSync(d).filter(n=>/^\d+(\.\d+)*$/.test(n)).sort((a,b)=>a.localeCompare(b,undefined,{numeric:true})).at(-1));})();
if(!args.includes('--no-auth'))throw Error('Explicit --no-auth required');
if(!args.includes('--inside')){
 fs.mkdirSync(out,{recursive:false});fs.mkdirSync(out+'/tmp');
 // The real attachment formatter, so the image case fills the box with exactly what the queue would.
 const b=spawnSync(desktop+'/node_modules/.bin/tsc',[desktop+'/src/main/claude-queue-input.ts','--module','commonjs','--target','es2022','--moduleResolution','bundler','--esModuleInterop','--skipLibCheck','--ignoreConfig','--types','node','--rootDir',desktop+'/src','--outDir',out+'/tmp/_built'],{encoding:'utf8'});if(b.status!==0)throw Error(b.stdout+b.stderr);
 const cmd=['--die-with-parent','--new-session','--unshare-net','--unshare-pid','--clearenv','--ro-bind','/','/','--proc','/proc','--dev','/dev','--bind',out,out,'--bind',out+'/tmp','/tmp','--setenv','HOME','/tmp','--setenv','PATH','/usr/bin:/bin','--setenv','CLAUDE_CLI',cli,'--chdir',desktop,process.execPath,self,'--inside','--no-auth','--out',out];
 const r=spawnSync('/usr/bin/bwrap',cmd,{env:{PATH:'/usr/bin:/bin'},encoding:'utf8',timeout:120000,maxBuffer:5e6});console.log(r.stdout);console.error(r.stderr);console.log('cli='+cli+' sandbox exit='+r.status);process.exitCode=r.status??1;
}else{
  // WHY O: bwrap binds <out>/tmp over /tmp, so the sandbox sees <out> under the shadowed /tmp; /tmp/_o lands in <out>/tmp/_o.
 const O='/tmp/_o';fs.mkdirSync(O,{recursive:true});
 const sleep=ms=>new Promise(r=>setTimeout(r,ms));
 const results=[];const marks=[];let worker;
 const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==','base64');fs.writeFileSync('/tmp/shot.png',png);
 const {prepareClaudeQueueInput}=(await import('node:module')).createRequire(import.meta.url)('/tmp/_built/main/claude-queue-input.js');
 const image=(await prepareClaudeQueueInput({text:'/tmp/shot.png what is in this',attachments:['/tmp/shot.png'],cwd:'/tmp'})).wireText;
 // [name, what the queue would fill, hook ms, Escape after ms]
 const cases=[['drop at once','drop probe one',0,0],['drop after 800ms','drop probe two',800,0],['Escape during hook','drop probe three',800,200],
  ['long single line (6000)','word '.repeat(1200).trim()+' END',400,200],['long pasted, 60 lines',Array.from({length:60},(_,i)=>'line '+i+' of a pasted block of text').join('\n'),400,200],
  ['several lines, blank and indented','first\n\n  indented second\n\tthird after a tab\nlast',400,200],['leading and trailing space','  padded words  \n',400,200],
  ['emoji and wide','ok 👍 👨‍👩‍👧‍👦 漢字テスト ｆｕｌｌ é é done',400,200],['image attachment',image,400,200]];
 const srv=http.createServer((req,res)=>{let b='';req.on('data',c=>b+=c);req.on('end',()=>{const m=JSON.parse(b);
  if(m.enter)worker.send({type:'input',data:'\r'});
  if(m.esc)setTimeout(()=>worker.send({type:'input',data:'\x1b'}),m.esc);
  if(m.result)results.push(m.result);if(m.done)results.done=true;res.end('{"ok":true}');});});
 await new Promise(r=>srv.listen(0,'127.0.0.1',r));const url='http://127.0.0.1:'+srv.address().port;
 const plugin=out+'/probe-plugin';fs.mkdirSync(plugin+'/.claude-plugin',{recursive:true});fs.mkdirSync(plugin+'/hooks',{recursive:true});
 fs.writeFileSync(plugin+'/.claude-plugin/plugin.json',JSON.stringify({name:'drop-probe',version:'1.0.0',description:'probe'}));
 fs.writeFileSync(plugin+'/hooks/hooks.json',JSON.stringify({modules:['./register.js']}));
 fs.writeFileSync(plugin+'/hooks/register.js',`
let started=false;let current=null;
async function send($,url,body){await $.http.fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});}
function wait($,ms){return new Promise(r=>$.clock.after(ms,r));}
async function run($){
 const url=await $.env.get('PROBE_URL');
 await wait($,2500);
 for(const [name,text,hookMs,escMs] of JSON.parse(await $.env.get('PROBE_CASES'))){
  const rec={name,samples:[]};current={hookMs,escMs,url,rec,done:false,t0:0};
  await $.prompt.fill({text,mode:'replace'});await wait($,300);rec.wire=text;rec.filled=(await $.prompt.read()).text;
  current.t0=await $.clock.now();await send($,url,{enter:true});
  let last=null;
  for(let i=0;i<120;i++){const t=(await $.prompt.read()).text;const now=await $.clock.now()-current.t0;if(t!==last){rec.samples.push({at:now,box:t,hook:rec.entered===undefined?'before':rec.returned===undefined?'inside':'after'});last=t;}await wait($,25);}
  rec.final=(await $.prompt.read()).text;current=null;
  // the queue clears the box only when what it reads is one of these; anything else leaves the message "Unconfirmed"
  rec.match={wire:rec.final===text,filled:rec.final===rec.filled,wireTrim:rec.final===text.trim(),filledTrim:rec.final===rec.filled.trim()};
  await $.prompt.fill({text:'',mode:'replace'});await wait($,500);
  await send($,url,{result:rec});
 }
 await send($,url,{done:true});
}
async function onSubmit($,e,next){
 const c=current;if(!c)return next(e);
 c.rec.entered=await $.clock.now()-c.t0;c.rec.submitted=e.text;
 if(c.escMs)await send($,c.url,{esc:c.escMs});
 await wait($,c.hookMs);
 c.rec.returned=await $.clock.now()-c.t0;
 return {drop:'probe drop'};
}
function onStart($,e,next){if(!started){started=true;$.clock.after(0,()=>run($));}return next(e);}
export function register(on){on('session.start',onStart);on('prompt.submit',onSubmit);}
`);
 const home='/tmp/h/home',config=home+'/.claude',project='/tmp/h/project';for(const p of[config,project])fs.mkdirSync(p,{recursive:true});
 fs.writeFileSync(config+'/.claude.json',JSON.stringify({hasCompletedOnboarding:true,numStartups:3,theme:'dark',projects:{[project]:{hasTrustDialogAccepted:true}}}));fs.writeFileSync(config+'/settings.json',JSON.stringify({promptSuggestionEnabled:false}));
 const api=await startFakeApi(Array(20).fill({text:'OK',wordMs:0}));
 const env={PATH:'/usr/bin:/bin',HOME:home,CLAUDE_CONFIG_DIR:config,TMPDIR:'/tmp',LANG:'C.UTF-8',TERM:'xterm-256color',ANTHROPIC_BASE_URL:api.url,ANTHROPIC_AUTH_TOKEN:'dummy-local-token',DISABLE_AUTOUPDATER:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',PROBE_URL:url,PROBE_CASES:JSON.stringify(cases)};
 worker=fork(desktop+'/src/main/pty-worker.js',[],{cwd:project,env,stdio:['ignore','pipe','pipe','ipc']});
 worker.on('message',m=>{if(m.type==='data'){fs.appendFileSync(O+'/terminal.raw',m.data);worker.send({type:'ack',n:m.data.length});}});
 worker.stderr.on('data',b=>fs.appendFileSync(O+'/worker.stderr',b));
 worker.send({type:'spawn',sessionId:'probe',command:cli,args:['--model','haiku','--permission-mode','default','--setting-sources','user','--plugin-dir',plugin,'--debug-file',O+'/debug.log'],controlEnv:{PROBE_URL:url,PROBE_CASES:JSON.stringify(cases)},cwd:project,cols:120,rows:40});
 const end=Date.now()+100000;while(!results.done&&Date.now()<end)await sleep(100);
 worker.send({type:'kill'});await sleep(300);await api.close();srv.close();
 fs.writeFileSync(O+'/results.json',JSON.stringify({cli,done:!!results.done,results},null,2));
 console.log('done='+!!results.done);for(const r of results)console.log(JSON.stringify({name:r.name,match:r.match,lengths:[r.wire.length,r.filled.length,r.final.length],emptyWhileHook:r.samples.some(x=>x.hook==='inside'&&x.box===''),restoredAfterMs:r.final?r.samples.at(-1).at-r.returned:null,final:r.final.slice(0,90)}));
}
