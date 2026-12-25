import { test } from 'node:test';
import assert from 'node:assert/strict';
import { indiaToday, remainingDays, serviceEnd } from '../service-validity';
import { PlatformOnboardingService, validateIdentity } from '../platform-onboarding.service';

test('service dates use IST midnight, not UTC or browser timezone',()=>{
  assert.equal(indiaToday(new Date('2026-12-07T18:29:59Z')),'2026-12-07');
  assert.equal(indiaToday(new Date('2026-12-07T18:30:00Z')),'2026-12-08');
  assert.equal(remainingDays('2027-01-07','2026-12-08'),30);
  assert.equal(remainingDays('2026-12-08','2026-12-08'),0);
  assert.equal(remainingDays('2026-12-07','2026-12-08'),-1);
});
test('calendar service terms clamp end-of-month and leap-year dates',()=>{
  assert.equal(serviceEnd('6_MONTHS','2026-08-31'),'2027-02-28');
  assert.equal(serviceEnd('12_MONTHS','2024-02-29'),'2025-02-28');
  assert.equal(serviceEnd('CUSTOM','2026-12-08','2027-03-01'),'2027-03-01');
  assert.throws(()=>serviceEnd('CUSTOM','2026-12-08','2026-12-07'));
  assert.throws(()=>serviceEnd('CUSTOM','2026-12-08','2027-02-30'));
});
test('identity upload is mandatory, limited to 5 MB and checked against its actual content',()=>{
  assert.throws(()=>validateIdentity());
  assert.throws(()=>validateIdentity({originalname:'x.pdf',mimetype:'application/pdf',buffer:Buffer.alloc(5242881)}));
  assert.throws(()=>validateIdentity({originalname:'x.jpg',mimetype:'image/jpeg',buffer:Buffer.from('%PDF-1.7')}));
  const result=validateIdentity({originalname:'../identity.pdf',mimetype:'application/pdf',buffer:Buffer.from('%PDF-1.7')});
  assert.equal(result.name,'identity.pdf');
  assert.equal(result.type,'application/pdf');
});
test('platform routes deny society users before reading confidential onboarding data',async()=>{
  const service=new PlatformOnboardingService({} as any,{} as any);
  const context={userId:'user',organizationId:'society',organization_id:'society',isSuperAdmin:false,isCrossOrganization:false,targetOrganizationId:null};
  await assert.rejects(()=>service.list(context),/Platform administrator access required/);
  await assert.rejects(()=>service.identity('society',context),/Platform administrator access required/);
  await assert.rejects(()=>service.resetPassword('society','user','test-password',context),/Platform administrator access required/);
  await assert.rejects(()=>service.renew('society',{servicePlan:'6_MONTHS'},context),/Platform administrator access required/);
});

test('platform onboarding reuses an existing administrator identity and never resets its password',async()=>{
  const oldKey=process.env.ORG_IDENTITY_ENCRYPTION_KEY;
  process.env.ORG_IDENTITY_ENCRYPTION_KEY='11'.repeat(32);
  const user={id:'existing-user',mobileNumber:'9000000001',passwordHash:'existing-hash'};
  const saved:Array<{userId:string;roleId:string;organization_id:string}>=[];
  const linked:any[]=[];
  let userWrites=0;
  const manager={
    getRepository(entity:any) {
      if(entity.name==='User') return {createQueryBuilder:()=>({where:()=>({take:()=>({getMany:async()=>[user]})})}),save:async()=>{userWrites++;throw Error('must not change global credentials');}};
      if(entity.name==='Role') return {findOneBy:async()=>({id:'admin-role',isActive:true})};
      if(entity.name==='UserRole') return {existsBy:async()=>false,save:async(row:any)=>{saved.push(row);return row;}};
      if(entity.name==='Organization') return {exists:async()=>false,save:async(row:any)=>row};
      throw Error('Unexpected repository '+entity.name);
    },
    query:async(sql:string,args:any[])=>{
      if(sql.includes('nextval')) return [{sequence:'1'}];
      if(sql.includes('INSERT INTO organization_onboarding')) linked.push(args);
      return [];
    },
  };
  const service=new PlatformOnboardingService({transaction:async(fn:any)=>fn(manager)} as any,{} as any);
  const dto={adminMobile:'9000000001',adminName:'Existing admin',name:'Second society',address:'Test address',representativeName:'Representative',representativeRole:'PRESIDENT' as const,representativeMobile:'9000000002',representativeEmail:'rep@example.invalid',servicePlan:'6_MONTHS' as const};
  const upload={originalname:'identity.pdf',mimetype:'application/pdf',buffer:Buffer.from('%PDF-1.7')};
  const context={userId:'platform',organizationId:null,organization_id:null,isSuperAdmin:true,isCrossOrganization:false,targetOrganizationId:null};
  try {
    const result=await service.create(dto,upload,context);
    assert.equal(saved.length,1); assert.equal(saved[0].userId,user.id); assert.equal(saved[0].organization_id,result.id);
    assert.equal(linked[0][5],user.id); assert.equal(userWrites,0); assert.equal(user.passwordHash,'existing-hash');
    await assert.rejects(()=>service.create({...dto,password:'test-password'},upload,context),/Leave the password empty/);
    assert.equal(saved.length,1); assert.equal(userWrites,0);
  } finally {
    if(oldKey===undefined) delete process.env.ORG_IDENTITY_ENCRYPTION_KEY; else process.env.ORG_IDENTITY_ENCRYPTION_KEY=oldKey;
  }
});
