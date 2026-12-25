import { createHash } from 'node:crypto';

export const memberKey = (groupId:string,userId:string) => createHash('sha256').update(JSON.stringify([groupId,userId])).digest('hex');
export const idFor = (key: string) => '#' + Buffer.from(key,'hex').toString('base64url').slice(0,12);
