import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { validateSync } from 'class-validator';
import { OrganizationGuard } from '../organization.guard';
import { RequireSecurityFeature, hasSecurityFeatures } from '../feature-plan';
import { RequirePermission, RequireOrganizationId } from '../../authorization/require-permission.decorator';
import { EditOrganizationDto } from '../dto/onboard-organization.dto';

class TestController {
  @RequireOrganizationId() @RequirePermission('visitor:read') visitor() {}
  @RequireOrganizationId() @RequireSecurityFeature() report() {}
  @RequireOrganizationId() @RequirePermission('resident:read') residents() {}
}
test('organization entitlement protects both visitor permissions and explicit security endpoints', async () => {
  for (const featurePlan of ['COMPLETE', 'COMMUNITY'] as const) {
    const org = { organizationId:'a', targetOrganizationId:'a', featurePlan, isSuperAdmin:false };
    const guard = new OrganizationGuard(new Reflector(), { getCurrentOrganization: async () => org } as any);
    for (const route of ['visitor', 'report', 'residents'] as const) {
      const req = { user:{ id:'actor' }, headers:{} };
      const context = { switchToHttp:()=>({getRequest:()=>req}), getHandler:()=>TestController.prototype[route], getClass:()=>TestController } as any;
      if (featurePlan === 'COMMUNITY' && route !== 'residents') await assert.rejects(guard.canActivate(context), ForbiddenException);
      else assert.equal(await guard.canActivate(context), true);
    }
  }
});
test('legacy Complete default and DTO restrict feature plan values', () => {
  assert.equal(hasSecurityFeatures(undefined), true);
  assert.equal(hasSecurityFeatures('COMPLETE'), true);
  assert.equal(hasSecurityFeatures('COMMUNITY'), false);
  const dto = new EditOrganizationDto();
  for (const plan of ['COMPLETE','COMMUNITY', undefined, null, 'FAKE']) {
    dto.featurePlan = plan as any;
    assert.equal(validateSync(dto).some(error => error.property === 'featurePlan'), plan === 'FAKE' || plan === null);
  }
});
