import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { LaunchPrecheck } from '@xmcl/core';

export async function fingerprint(file: string) {
 const s=await fs.stat(file); if(!s.isFile())throw new Error('Ожидался обычный файл: '+path.basename(file));
 return `${s.size}:${s.mtimeMs}:${s.ctimeMs}:${s.ino}`;
}
interface Receipt { stamp:string; hash:string; at:number }
export class IntegrityCache {
 private entries:Record<string,Receipt>={}; private loading?:Promise<void>;
 hits=0; hashed=0;
 constructor(private filename:string){}
 async load(){return this.loading??=(async()=>{try{const data=JSON.parse(await fs.readFile(this.filename,'utf8'));this.entries=data&&typeof data==='object'&&!Array.isArray(data)?data:{};}catch{this.entries={};}})();}
 async verify(file:string,expected?:string){
  await this.load();const stamp=await fingerprint(file);if(!expected)return;
  const previous=this.entries[file];if(previous?.stamp===stamp&&previous.hash===expected&&Date.now()-previous.at<7*86400000){this.hits++;return;}
  const hash=createHash('sha1');for await(const chunk of createReadStream(file))hash.update(chunk);this.hashed++;
  if(hash.digest('hex')!==expected)throw new Error(`Повреждён ${path.basename(file)}. Нажмите «Проверить файлы» в сборке.`);
  if(await fingerprint(file)!==stamp)throw new Error('Файл изменился во время проверки');
  this.entries[file]={stamp,hash:expected,at:Date.now()};
 }
 checkVersion:LaunchPrecheck=async(resource,version)=>{await this.verify(resource.getVersionJar(version.minecraftVersion),version.downloads.client?.sha1);};
 checkLibraries:LaunchPrecheck=async(resource,version)=>{
  // Bounded batches avoid disk contention on HDDs and low-memory PCs.
  for(let i=0;i<version.libraries.length;i+=8)await Promise.all(version.libraries.slice(i,i+8).map(l=>this.verify(resource.getLibraryByPath(l.download.path),l.download.sha1)));
 };
 async save(){await fs.mkdir(path.dirname(this.filename),{recursive:true});await fs.writeFile(this.filename+'.tmp',JSON.stringify(this.entries));await fs.rename(this.filename+'.tmp',this.filename);}
 async invalidate(){await this.load();this.entries={};await this.save();}
}
