import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DataSource } from 'typeorm';
import { AuthService } from '../auth.service';
import { AuthorizationService } from '../../authorization/authorization.service';
import { OrganizationContextService } from '../../organization/organization-context.service';

test('multi-society workspace scope is explicit, rejects an unrelated society and resolves the correct active role', async () => {
  const memberships = [
    { id: 'm1', userId: 'u', roleId: 'role-a', organization_id: 'a' },
    { id: 'm2', userId: 'u', roleId: 'role-b', organization_id: 'b' },
  ];
  const roles = [{ id: 'role-a', name: 'RESIDENT', isActive: false }, { id: 'role-b', name: 'SOCIETY_ADMIN', isActive: true }];
  const db = { getRepository(entity: string | { name: string }) {
    const name = typeof entity === 'string' ? entity : entity.name;
    if (name === 'UserRole') return {
      findBy: async () => memberships,
      findOneBy: async (where: any) => memberships.find(m => m.organization_id === where.organization_id) ?? null,
    };
    if (name === 'Role') return { findOneBy: async (where: any) => roles.find(r => r.id === where.id) ?? null };
    if (name === 'Organization') return { findOneBy: async (where: any) => ({ id: where.id, isActive: true, featurePlan: 'COMPLETE' }) };
    throw Error('Unexpected repository');
  } } as unknown as DataSource;
  const auth = new AuthorizationService(db);
  assert.equal(await auth.getUserRole('u'), null);
  assert.equal(await auth.getUserRole('u', 'a'), null);
  assert.equal((await auth.getUserRole('u', 'b'))?.role.name, 'SOCIETY_ADMIN');
  assert.equal(await auth.getUserRole('u', 'unrelated'), null);
  // Both memberships active: no header must never silently select the first.
  roles[0].isActive = true;
  const context = new OrganizationContextService(db);
  const request = (org?: string) => ({ user: { id: 'u' }, headers: org ? { 'x-organization-id': org } : {} }) as any;
  assert.equal((await context.getCurrentOrganization(request())).organizationId,null);
  assert.equal((await context.getCurrentOrganization(request('b'))).organizationId,'b');
  assert.equal((await context.getCurrentOrganization(request('unrelated'))).organizationId,null);
});

test('auth/me returns real society and flat metadata only for available resident memberships', async () => {
  const orgs = [
    {id:'a',name:'Maple Heights',address:'Address A',isActive:true,featurePlan:'COMPLETE'},
    {id:'b',name:'Cedar Residency',address:'Address B',isActive:true,featurePlan:'COMMUNITY'},
    {id:'c',name:'Inactive',isActive:false,featurePlan:'COMPLETE'},
    {id:'d',name:'Expired',isActive:true,serviceEndDate:'2000-01-01',featurePlan:'COMPLETE'},
    {id:'e',name:'Revoked access',isActive:true,featurePlan:'COMPLETE'},
  ];
  const db = { getRepository(entity: { name: string }) {
    if(entity.name==='User')return {findOneBy:async()=>({id:'u',mobileNumber:'9000000000'})};
    if(entity.name==='Organization')return {findOneBy:async({id}:any)=>orgs.find(o=>o.id===id)};
    if(entity.name==='Resident')return {findOneBy:async({organization_id}:any)=>organization_id==='e'?null:{flat_id:'flat-'+organization_id}};
    if(entity.name==='Flat')return {findOneBy:async({organization_id}:any)=>({flat_identifier:organization_id==='a'?'101':'502'})};
    throw Error('Unexpected repository '+entity.name);
  } } as unknown as DataSource;
  const authorization = {getUserMemberships:async()=>orgs.map(o=>({organizationId:o.id,role:'RESIDENT',permissions:['visitor:my','resident:my']}))} as unknown as AuthorizationService;
  const auth = new AuthService({} as any, db, {} as any, authorization);
  const context=await auth.getAuthContext('u');
  assert.deepEqual(context.memberships.map(m=>m.organizationId),['a','b']);
  const cards=context.memberships as Array<any>;
  assert.equal(cards[0].organizationName,'Maple Heights');
  assert.equal(cards[0].flatIdentifier,'101');
  assert.equal(cards[1].organizationAddress,'Address B');
  assert.equal(cards[1].flatIdentifier,'502');
  assert.deepEqual(cards[1].permissions,['resident:my']);
});
