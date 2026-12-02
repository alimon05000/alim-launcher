import fs from 'node:fs/promises';
import path from 'node:path';
import { Store } from '../electron/store';
import { Game } from '../electron/game';
import { Content } from '../electron/content';
import { Maps, mapCatalog } from '../electron/maps';
import { Optimization } from '../electron/optimization';
import { offlineUuid } from '../electron/security';
async function main(){
 const source=path.join(process.env.APPDATA!,'alim-launcher');const live=JSON.parse(await fs.readFile(path.join(source,'state.json'),'utf8'));const original=live.profiles.find((p:any)=>p.id===live.selected);const data=path.resolve('work/update-1.1/acceptance');const store=new Store(data);await store.load();store.state.account={name:'AlimTest',uuid:offlineUuid('AlimTest')};await fs.mkdir(store.state.settings.root,{recursive:true});for(const dir of ['runtime','java']){const dest=path.join(store.state.settings.root,dir);try{await fs.symlink(path.join(live.settings.root,dir),dest,'junction');}catch(e:any){if(e.code!=='EEXIST')throw e;}}
 let p=store.state.profiles[0];if(!p){p=await store.add({...original,name:'Update acceptance'});Object.assign(p,{installedVersion:original.installedVersion});await store.save();const target=path.join(store.state.settings.root,'profiles',p.id),src=path.join(live.settings.root,'profiles',original.id);await fs.mkdir(target,{recursive:true});for(const name of ['mods','config','content.json','options.txt'])try{await fs.cp(path.join(src,name),path.join(target,name),{recursive:true});}catch(e:any){if(e.code!=='ENOENT')throw e;}await fs.mkdir(path.join(target,'logs'),{recursive:true});}
 const game=new Game(store),maps=new Maps(game),content=new Content(game),optimization=new Optimization(game,content);let last='';game.on('progress',s=>{if(s.phase!==last){last=s.phase;console.log(s.phase);}});game.on('log',line=>{if(/ERROR|Exception|Подготовка|завершён|запущен/.test(line))console.log(line);});const report:any={profile:p.minecraft,loader:p.loader,maps:[],launches:[]};
 for(const m of mapCatalog){const start=Date.now();try{const worlds=await maps.install(p.id,m.id);report.maps.push({id:m.id,status:'installed',worlds,ms:Date.now()-start});}catch(e:any){report.maps.push({id:m.id,status:'failed',error:e.message});}await fs.writeFile('work/update-1.1/acceptance-results.json',JSON.stringify(report,null,2));}
 console.log('PLAN',JSON.stringify(await optimization.plan(p.id),null,2));if(!(await optimization.status(p.id)).active)report.optimization=await optimization.apply(p.id,'balanced',true);
 for(let run=0;run<2;run++){
  const ready=new Promise<void>((resolve,reject)=>{const timer=setTimeout(()=>{cleanup();reject(new Error('Minecraft не запустился за 150 секунд'));},150000);let settling=false;const listener=(line:string)=>{if(!settling&&/Created: .*atlas|OpenAL initialized/.test(line)){settling=true;setTimeout(()=>{cleanup();game.child?resolve():reject(new Error('Minecraft завершился после инициализации'));},8000);}};const exit=()=>{cleanup();reject(new Error('Minecraft завершился до инициализации'));};const cleanup=()=>{clearTimeout(timer);game.off('log',listener);game.off('game-exit',exit);};game.on('log',listener);game.on('game-exit',exit);});
  await game.play(p.id);try{await ready;report.launches.push({...game.metrics,status:'launched'});}finally{if(game.child){const exit=new Promise(r=>game.once('game-exit',r));await game.cancel();await exit;}}await fs.writeFile('work/update-1.1/acceptance-results.json',JSON.stringify(report,null,2));
 }
 const before=await content.list(p.id,'mods');await optimization.restore(p.id);const restored=await content.list(p.id,'mods');report.rollback={removed:before.length-restored.length,active:(await optimization.status(p.id)).active};console.log(JSON.stringify(report,null,2));await fs.writeFile('work/update-1.1/acceptance-results.json',JSON.stringify(report,null,2));if(report.maps.some((m:any)=>m.status==='failed'))process.exitCode=1;
}
main().catch(e=>{console.error(e);process.exitCode=1;});

