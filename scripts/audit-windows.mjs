import {execFileSync,spawn} from 'node:child_process';
import {DatabaseSync} from "node:sqlite";
import {mkdirSync,mkdtempSync,readFileSync,readdirSync,writeFileSync,unlinkSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
assert.equal(process.env.RUNNER_OS,'Windows');
assert.equal(process.env.GITHUB_ACTIONS,'true');
const temp=process.env.RUNNER_TEMP;
const data=join(process.env.APPDATA,'live-recorder');
mkdirSync(data,{recursive:true});
const dbFile=join(data,'live-recorder.db');
assert(!existsSync(dbFile));
function sentinel(create=false){
 assert(existsSync(dbFile));
 const db=new DatabaseSync(dbFile);
 if(create)db.exec("CREATE TABLE audit_test(value TEXT); INSERT INTO audit_test VALUES('retained')");
 assert.equal(db.prepare('SELECT value FROM audit_test').get().value,'retained');
 db.close();
}
const root=mkdtempSync(join(temp,'install-'));
const bin=join(root,'app.exe');
const setup=resolve('release',readdirSync('release').find(x=>x.endsWith('-setup.exe')));
const read=p=>readFileSync(p,'utf8');
const ready=join(data,'state/ready.json');
const log=join(data,'state/backend.log');
const version=JSON.parse(read('package.json')).version;
const entry=join(root,'backend/dist/index.js');
const dep=join(root,'backend/node_modules/ws/lib/websocket.js');
const files=JSON.parse(read('frontend/src-tauri/.bundle/integrity.json'));
const marker=join(data,'sentinel');
console.log('production default data directory',data);
writeFileSync(marker,'retained');
function verify(){
 for(const f of files)assert.equal(createHash('sha256').update(readFileSync(join(root,f.path))).digest('hex'),f.sha256,f.path);
 assert.equal(read(marker),'retained');sentinel();
 console.log('PASS all',files.length,'SHA256 checks and user data marker');
}
function install(exe,args){
 console.log('install',exe,args);
 const start=Date.now();
 execFileSync(exe,args,{timeout:150000,stdio:'inherit'});
 console.log('install ms', Date.now()-start);
}
async function test(name,expected,auto=false){
 console.log('START',name);
 const start=Date.now();
 const app=auto?null:spawn(bin,[],{stdio:'ignore'});
 let ok=false;
 try{
 for(let i=0;i<180;i++){
 await sleep(500);
 if(app?.exitCode!=null)throw Error('app exited '+app.exitCode);
 if(!existsSync(ready))continue;
 let r,h;
 try{
 r=JSON.parse(read(ready));
 h=await (await fetch('http://127.0.0.1:'+r.port+'/api/v1/health',{signal:AbortSignal.timeout(1500)})).json();
 }catch{continue}
 assert.equal(h.serviceStatus.instanceId,r.instanceId);
 assert.equal(h.serviceStatus.version,expected);
 console.log('PASS',name,'version',h.serviceStatus.version,'healthy ms',Date.now()-start);
 ok=true;
 break;
 }
 assert(ok,'timeout');
 }finally{
 if(!ok)execFileSync('pwsh',['-NoProfile','-Command','Get-Process app,node,msedgewebview2 -ErrorAction SilentlyContinue | Select-Object Id,Path,MainWindowTitle; exit 0'],{stdio:'inherit'});
 if(!ok&&existsSync(log))console.log(read(log).slice(-2300));
 execFileSync('pwsh',['-NoProfile','-Command',"$p = Get-Process -Name app -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '"+bin+"' }; if (!$p) { throw 'no app' }; foreach ($a in $p) { taskkill /PID $a.Id /T /F | Out-Null }"],{timeout:20000});
 await sleep(2000);
 if(existsSync(ready))unlinkSync(ready);
 }
}
install(join(temp,'old.exe'),['/S','/D='+root]);
await test('previous installation','1.7.1');
sentinel(true);
writeFileSync(dep,Buffer.alloc(readFileSync(dep).length));
install(setup,['/P','/UPDATE','/R','/ARGS']);
try{await test('upgrade with automatic relaunch',version,true)}catch(e){console.error(e);process.exitCode=1;await test('manual after upgrade',version)}
verify();
writeFileSync(dep,Buffer.alloc(readFileSync(dep).length));
await test('zeroed ws dependency',version);
verify();
unlinkSync(entry);
await test('missing entry point',version);
verify();
writeFileSync(entry,Buffer.alloc(readFileSync(entry).length));
unlinkSync(dep);
await test('zeroed entry and deleted dependency',version);
verify();
await test('healthy restart',version);
verify();
