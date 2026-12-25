import { Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { AuthService } from '../../auth/auth.service';
import { isUUID } from 'class-validator';
import { DataSource } from 'typeorm';
import { hasSecurityFeatures } from '../../organization/feature-plan';
import { Resident } from '../../database/entities/resident.entity';
import { VisitorVisit } from '../../database/entities/visitor-visit.entity';
import type { VisitorLiveEvent } from './visitor-live.events';

export interface LiveCredentials {
  accessToken: string;
  organizationId: string;
}
export interface LiveIdentity extends LiveCredentials {
  userId: string;
  expiresAt: number;
}

@Injectable()
export class VisitorLiveAuthorization {
  constructor(
    private readonly source: DataSource,
    private readonly jwt: JwtService,
    private readonly auth: AuthService,
  ) {}

  async authenticate(input: unknown): Promise<LiveIdentity> {
    return (await this.authorize(input)).identity;
  }

  private async authorize(input: unknown): Promise<{ identity: LiveIdentity; access: 'staff' | 'resident' }> {
    if (!input || typeof input !== 'object' || Array.isArray(input))
      throw new Error('LIVE_AUTH_DENIED');
    const allowed = ['accessToken', 'organizationId'];
    if (
      Object.keys(input).some((key) => !allowed.includes(key)) ||
      !('accessToken' in input) ||
      typeof input.accessToken !== 'string' ||
      input.accessToken.length > 4096 ||
      !('organizationId' in input) ||
      typeof input.organizationId !== 'string' ||
      !isUUID(input.organizationId)
    )
      throw new Error('LIVE_AUTH_DENIED');
    const secret = process.env.JWT_ACCESS_TOKEN_SECRET;
    if (!secret) throw new Error('LIVE_AUTH_DENIED');
    const payload: unknown = this.jwt.verify(input.accessToken, {
      secret,
      algorithms: ['HS256'],
    });
    if (
      !payload ||
      typeof payload !== 'object' ||
      !('sub' in payload) ||
      typeof payload.sub !== 'string' ||
      !isUUID(payload.sub) ||
      !('exp' in payload) ||
      typeof payload.exp !== 'number' ||
      !Number.isFinite(payload.exp) ||
      payload.exp * 1000 <= Date.now()
    )
      throw new Error('LIVE_AUTH_DENIED');
    if (!('sid' in payload) || typeof payload.sid !== 'string' || !this.auth) throw new Error('LIVE_AUTH_DENIED');
    const context = await this.auth.validateOrganizationAccessSession(payload.sid, payload.sub, input.organizationId);
    const identity = {
      accessToken: input.accessToken,
      organizationId: input.organizationId,
      userId: payload.sub,
      expiresAt: payload.exp * 1000,
    };
    if (!hasSecurityFeatures(context.featurePlan) || identity.expiresAt <= Date.now()) throw new Error('LIVE_AUTH_DENIED');
    if (
      ['SOCIETY_ADMIN', 'GUARD'].includes(context.role) &&
      context.permissions.includes('visitor:read')
    )
      return { identity, access: 'staff' };
    if (context.role === 'RESIDENT' && context.permissions.includes('visitor:my'))
      return { identity, access: 'resident' };
    throw new Error('LIVE_AUTH_DENIED');
  }

  async canReceive(
    identity: LiveIdentity,
    event: VisitorLiveEvent,
  ): Promise<boolean> {
    if (
      identity.organizationId !== event.organizationId ||
      identity.expiresAt <= Date.now()
    )
      return false;
    // Full JWT/session/membership check once per delivery, not once in the
    // gateway and then again here. Never trust the connection-time role.
    const fresh = await this.authorize({
      accessToken: identity.accessToken,
      organizationId: identity.organizationId,
    });
    if (fresh.identity.userId !== identity.userId || fresh.identity.expiresAt !== identity.expiresAt) throw new Error('LIVE_AUTH_DENIED');
    const visit = await this.source.getRepository(VisitorVisit).findOneBy({
      id: event.visitId,
      organization_id: identity.organizationId,
    });
    if (!visit) return false;
    if (fresh.access === 'staff') return true;
    return !!(await this.source.getRepository(Resident).findOneBy({
      id: visit.host_resident_id,
      user_id: identity.userId,
      organization_id: identity.organizationId,
      isActive: true,
    }));
  }
}
