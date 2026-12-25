import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BadRequestException, ConflictException } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import type { FileService } from '../../files/file.service';
import { SocietySettingsService } from '../../society-settings/settings.service';
import { assertNewVisitorCategory, parseVisitorRules } from '../../society-settings/visitor-rules';

const policy = { id: 'guest', type: 'Personal Guest', autoApprove: 'Resident Approval Required', maxDuration: '0-4 hr', photoReq: 'Optional', idReq: 'No', vehicleReq: 'Mandatory if Vehicle', allowedGates: 'All Gates', status: 'Active' };
const partner = { id: 'delivery', name: 'Test Delivery', type: 'Parcel', allowedGate: 'All Gates', hours: '24x7 Open', verification: 'Guard Discretion', push: 'Enabled', status: 'Active' };
const rules = { policies: [policy], deliveryPartners: [partner], revision: 0 };

test('visitor policies and delivery partners validate identifiers, choices and duplicates', () => {
  assert.deepEqual(parseVisitorRules(rules), rules);
  assert.throws(() => parseVisitorRules({ ...rules, policies: [policy, { ...policy, id: 'second' }] }), BadRequestException);
  assert.throws(() => parseVisitorRules({ ...rules, deliveryPartners: [{ ...partner, hours: 'invalid' }] }), BadRequestException);
  assert.throws(() => parseVisitorRules({ ...rules, policies: [{ ...policy, photoReq: 'invalid' }] }), BadRequestException);
});

test('new visits accept only active configured categories; legacy societies remain compatible', () => {
  assert.doesNotThrow(() => assertNewVisitorCategory(undefined, 'Legacy category'));
  assert.doesNotThrow(() => assertNewVisitorCategory(rules, 'Personal Guest'));
  assert.throws(() => assertNewVisitorCategory(rules, 'Unknown'), BadRequestException);
  assert.throws(() => assertNewVisitorCategory({ ...rules, policies: [{ ...policy, status: 'Inactive' }] }, 'Personal Guest'), BadRequestException);
});

test('rules are scoped to one society and reject a stale revision', async () => {
  const rows = new Map<string, any>(['a','b'].map(id => [id, { id, name: id, address: '', master_settings: { profile: { registrationNumber: 'existing', currencyCode: 'INR' } } }]));
  const repo = { findOne: async ({where}: any) => rows.get(where.id), save: async (row: any) => rows.set(row.id, row) };
  const source = { getRepository: () => repo, transaction: async (work: any) => work({ getRepository: () => repo }) } as unknown as DataSource;
  const settings = new SocietySettingsService(source, {} as FileService);
  const saved = await settings.saveVisitorRules('a', rules);
  assert.equal(saved.revision, 1);
  assert.equal((await settings.visitorRules('a')).policies.length, 1);
  assert.equal((await settings.visitorRules('b')).policies.length, 0);
  assert.equal((await settings.read('a')).profile.registrationNumber, 'existing');
  await assert.rejects(settings.saveVisitorRules('a', rules), ConflictException);
});