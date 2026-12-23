import { promises as fs, constants } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { uploadDir, pasteDir } from './upload-store';
import type { QueueRefusalReason } from '../shared/conversation-queue-channel-types';
const refused = (message: string, reason: QueueRefusalReason) => Object.assign(Error(message), { reason });
/** An attached file that is not there any more; the refusal names it, so the person can take it out. */
export class MissingAttachment extends Error {
  constructor(readonly missingFile: string) { super('A queued attachment is unavailable: ' + missingFile); }
}
const statAttachment = async (file: string) => {
  try { return await fs.stat(file); } catch (error) {
    throw (error as NodeJS.ErrnoException).code === 'ENOENT' ? new MissingAttachment(file) : refused(`Queued attachment could not be read: ${(error as Error).message}`, 'file-unreadable');
  }
};

/** Preserve the app's expiring clipboard/uploads. Ordinary project paths retain their editing targets. */
export async function retainQueueAttachments(userDataRoot: string, queueId: string, paths: string[], clipboardRoot = pasteDir(), uploadsRoot = uploadDir()): Promise<string[]> {
 if(!/^[a-f0-9-]{36}$/i.test(queueId))throw Error('Invalid queue attachment identity');
 const clipboard = clipboardRoot; const retained: string[] = [],created:string[]=[];
 try {for(const original of paths){
  const ownedPaste=path.dirname(original)===clipboard&&/^paste-[0-9]+\.png$/.test(path.basename(original));
  const ownedUpload=path.dirname(original)===uploadsRoot;
  // Checked now, at Send: found only at delivery, a missing file leaves the message stuck at the head of the queue.
  if(!ownedPaste&&!ownedUpload){if(path.isAbsolute(original))await statAttachment(original);retained.push(original);continue;}
  const directory=path.join(userDataRoot,'queue-files',queueId);// WHY keep the original name after the hash (2026-10-22): other screens and a reloaded chat show this path as the file chip.
  const ext=path.extname(original).match(/^\.[a-zA-Z0-9]{1,12}$/)?.[0]??'.bin';const shown=path.basename(original,path.extname(original)).replace(/[^A-Za-z0-9._-]/g,'_').slice(0,64)||'file';
  const folder=path.join(directory,createHash('sha256').update(original).digest('hex'));const target=path.join(folder,shown+ext);
  try{const old=await fs.stat(target);if(old.isFile()&&old.size<=32*1024*1024){retained.push(target);continue;}}catch{/* first preservation */}
  const stat=await statAttachment(original);
  if(!stat.isFile())throw refused('Queued attachment is not a file.','file-unreadable');
  if(stat.size>32*1024*1024)throw refused('Queued clipboard image is too large or unavailable.','file-too-large');
  // WHY link a private completed copy: concurrent captures keep the first immutable file, never replace it.
  await fs.mkdir(folder,{recursive:true,mode:0o700});const temporary=`${target}.${process.pid}.${randomUUID()}.tmp`;
  try{await fs.copyFile(original,temporary,constants.COPYFILE_EXCL);const copied=await fs.stat(temporary);if(copied.size>32*1024*1024)throw refused('Queued clipboard image exceeds limits.','file-too-large');try{await fs.link(temporary,target);created.push(target);}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}}
  finally{await fs.rm(temporary,{force:true}).catch(()=>{});}
  retained.push(target);
 }
 return retained;
 }catch(error){
  // Only this capture's unpublished files; never delete reused/accepted shared attachments.
  await Promise.all(created.map(file=>fs.rm(file,{force:true}).then(()=>fs.rmdir(path.dirname(file))).catch(()=>{})));throw error;
 }
}
