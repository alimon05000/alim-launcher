import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import yauzl from 'yauzl';
import type { LaunchPrecheck } from '@xmcl/core';
import { fingerprint } from './integrity';
// Sequential extraction with current yauzl streams on Node 24.
// Archive names never become output paths; only Windows DLL basenames are used.
export const extractNatives: LaunchPrecheck=async(resource,version,options)=>{
 const target=options.nativeRoot||resource.getNativesRoot(version.id);await fsp.mkdir(target,{recursive:true});
 const libraries=version.libraries.filter(l=>l.isNative||l.classifier.startsWith('natives'));
 const sources=await Promise.all(libraries.map(l=>fingerprint(resource.getLibraryByPath(l.download.path))));
 const marker=path.join(target,'.alim-natives.json');
 try{const old=JSON.parse(await fsp.readFile(marker,'utf8'));if(JSON.stringify(old.sources)===JSON.stringify(sources)&&Date.now()-old.at<7*86400000){const outputs=await Promise.all(old.files.map(async(f:{name:string;stamp:string})=>{if(path.basename(f.name)!==f.name)throw new Error('Invalid native cache');return await fingerprint(path.join(target,f.name))===f.stamp;}));if(outputs.every(Boolean))return;}}catch{/* A changed archive or DLL requires extraction. */}
 for(const lib of libraries){
  await new Promise<void>((resolve,reject)=>{
   yauzl.open(resource.getLibraryByPath(lib.download.path),{lazyEntries:true},(err,zip)=>{
    if(err||!zip)return reject(err||new Error('Повреждена native-библиотека'));
    zip.on('error',reject);zip.on('end',resolve);zip.on('entry',entry=>{
     const name=entry.fileName;const parts=name.split('/');const excluded=lib.extractExclude?.some(x=>name.startsWith(x));const platform=!name.includes('/')||(parts[0]==='windows'&&['x64','amd64'].includes(parts[1]));
     if(excluded||!platform||name.startsWith('META-INF/')||name.endsWith('/')||!name.toLowerCase().endsWith('.dll')){zip.readEntry();return;}
     zip.openReadStream(entry,(error,stream)=>{if(error||!stream){zip.close();reject(error);return;}pipeline(stream,fs.createWriteStream(path.join(target,path.basename(name)))).then(()=>zip.readEntry()).catch(e=>{zip.close();reject(e);});});
    });zip.readEntry();
   });
  });
 }
 const files=await Promise.all((await fsp.readdir(target)).filter(n=>n.endsWith('.dll')).map(async name=>({name,stamp:await fingerprint(path.join(target,name))})));
 await fsp.writeFile(marker,JSON.stringify({sources,files,at:Date.now()}));
};
