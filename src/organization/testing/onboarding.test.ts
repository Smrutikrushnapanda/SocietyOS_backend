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
