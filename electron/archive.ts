import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { crc32 } from 'node:zlib';
import { Transform } from 'node:stream';
import yauzl, { type ZipFile, type Entry } from 'yauzl';
import { inside, safeName } from './security';

export function archivePath(name:string){
 if(name.includes('\\')||name.startsWith('/')||name.includes(':')||name.includes('\0'))throw new Error('Небезопасный путь в ZIP');
 const parts=name.replace(/\/$/,'').split('/');if(parts.some(p=>!p||p==='.'||p==='..'))throw new Error('Выход за пределы ZIP');
 for(const p of parts)safeName(p);return parts.join('/');
}
export async function openArchive(file:string):Promise<ZipFile>{return new Promise((resolve,reject)=>yauzl.open(file,{lazyEntries:true,autoClose:false},(e,z)=>e||!z?reject(e||new Error('Некорректный ZIP')):resolve(z)));}
export async function entriesOf(zip:ZipFile):Promise<Entry[]>{return new Promise((resolve,reject)=>{
 const entries:Entry[]=[];let total=0;const fail=(e:Error)=>{zip.close();reject(e);};
 zip.on('error',fail);zip.on('end',()=>resolve(entries));zip.on('entry',e=>{try{archivePath(e.fileName);if((e.generalPurposeBitFlag&1)!==0||((e.externalFileAttributes>>>16)&0xf000)===0xa000)throw new Error('Зашифрованные файлы и ссылки в картах запрещены');total+=e.uncompressedSize;if(entries.length>=100000||total>4*1024**3||e.uncompressedSize>512*1024**2||e.uncompressedSize/Math.max(1,e.compressedSize)>2000)throw new Error('ZIP превышает безопасные ограничения распаковки');entries.push(e);zip.readEntry();}catch(error){fail(error as Error);}});zip.readEntry();
});}
export async function extractEntries(zip:ZipFile,entries:Entry[],root:string,prefix:string,signal?:AbortSignal,onProgress?:(done:number,total:number)=>void){
 const selected=entries.filter(e=>e.fileName.startsWith(prefix)&&e.fileName!==prefix);let done=0;
 for(const e of selected){signal?.throwIfAborted();const name=e.fileName.slice(prefix.length);archivePath(name);if(/\.(exe|dll|bat|cmd|ps1|vbs|com|jar|lnk)$/i.test(name))throw new Error('Исполняемые файлы не разрешены в архиве мира');const dest=inside(root,name);if(name.endsWith('/')){await fs.mkdir(dest,{recursive:true});continue;}await fs.mkdir(path.dirname(dest),{recursive:true});const stream=await new Promise<NodeJS.ReadableStream>((resolve,reject)=>zip.openReadStream(e,(err,s)=>err||!s?reject(err):resolve(s)));let crc=0;const check=new Transform({transform(chunk,_,cb){crc=crc32(chunk,crc);cb(null,chunk);}});await pipeline(stream,check,createWriteStream(dest,{flags:'wx'}),{signal});if(crc!==e.crc32)throw new Error('Повреждён ZIP: контрольная сумма '+name);onProgress?.(++done,selected.length);}
}
