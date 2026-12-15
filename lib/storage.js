import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {mkdir,writeFile,rename,copyFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
const base=dirname(dirname(fileURLToPath(import.meta.url)));
const bundled=join(base,'data');
// Only this installation owns these paths. A separate checkout never inherits live data.
const local=base.replaceAll('\\','/').toLowerCase()==='d:/dsh-plugins-src/dsh-prompt-board';
export const stateDir=local?'D:/DeepSeekHar/_dshstate/prompt-board':bundled;
export const userDir=local?'D:/DeepSeekHar/_dshdata/prompt-board':bundled;
let writing=false;
export async function saveLibrary(body){
  if(writing) throw new Error('已有保存操作，请刷新后重试');
  writing=true;
  try {
    await mkdir(userDir,{recursive:true});
    const file=join(userDir,'library.json'), id=Date.now()+'-'+randomUUID();
    const tmp=join(userDir,'.library.'+id+'.tmp');
    try { await copyFile(file,join(userDir,'library.bak-'+id+'.json'),1); }
    catch(e){ if(e.code!=='ENOENT') throw e; }
    await writeFile(tmp,JSON.stringify(body,null,2),{flag:'wx'});
    await rename(tmp,file);
  } finally { writing=false; }
}
