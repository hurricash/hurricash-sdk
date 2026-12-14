import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {getAddressDecoder} from '@solana/kit';
import {releaseVerification,stageAccountBytes,verificationAddresses,verificationProgram,type StageSnapshot} from '../src/staged.ts';

test('cleanup rejects a same-wallet account linked to another verification session',async()=>{
  const keys=getAddressDecoder();
  const key=(n:number)=>keys.decode(new Uint8Array(32).fill(n));
  const addresses=await verificationAddresses({authority:key(1),buffer:key(2),air:key(3),fri:key(4),serial:0n});
  const data=new Uint8Array(stageAccountBytes.air);
  data.set(createHash('sha256').update('account:AirCheckpoint').digest().subarray(0,8));
  data.fill(1,8,40);
  data.fill(17,40,72);
  const snapshot:StageSnapshot={sequence:null,session:null,ood:null,pcs:null,air:{owner:verificationProgram,data},mmcs:null,reduction:null,fri:null};
  await assert.rejects(releaseVerification(addresses,snapshot,true),/unrelated verification checkpoint/);
});
