import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import type { EntityManager, Repository } from 'typeorm';
import { User } from '../database/entities/user.entity';
import { UserRole } from '../database/entities/user-role.entity';

export function canonicalPhone(phone: string): string {
  if (typeof phone !== 'string' || !/^\+?[\d\s()-]+$/.test(phone.trim())) {
    throw new BadRequestException('A valid mobile number is required');
  }
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 15)
    throw new BadRequestException('Mobile number must contain 10 to 15 digits');
  return digits.length === 12 && digits.startsWith('91')
    ? digits.slice(2)
    : digits;
}

export async function findPhoneUser(
  repo: Repository<User>,
  phone: string,
): Promise<User | null> {
  const canonical = canonicalPhone(phone);
  const digits =
    canonical.length === 10 ? [canonical, `91${canonical}`] : [canonical];
  const users = await repo
    .createQueryBuilder('identity')
    .where(
      "regexp_replace(identity.mobileNumber, '[^0-9]', '', 'g') IN (:...digits)",
      { digits },
    )
    .take(2)
    .getMany();
  if (users.length > 1)
    throw new ConflictException(
      'This mobile number is linked to multiple accounts. Contact society administration.',
    );
  return users[0] ?? null;
}

export async function changeUserPhone(
  manager: EntityManager,
  userId: string,
  phone: string,
  expectedPhone?: string,
): Promise<{ from: string; to: string } | null> {
  const repo = manager.getRepository(User);
  const user = await repo.findOne({
    where: { id: userId },
    lock: { mode: 'pessimistic_write' },
  });
  if (!user) throw new NotFoundException('Linked user account not found');
  const next = canonicalPhone(phone);
  if (canonicalPhone(user.mobileNumber) === next) return null;
  // One login is shared by all memberships. A society-local edit must not
  // change another society's login credentials or contact identity.
  const memberships = await manager.getRepository(UserRole).findBy({ userId });
  if (memberships.length > 1) {
    throw new ConflictException('This login is shared by multiple societies. Contact platform support to change its mobile number.');
  }
  if (
    expectedPhone !== undefined &&
    canonicalPhone(user.mobileNumber) !== canonicalPhone(expectedPhone)
  ) {
    throw new ConflictException(
      'Profile contact and login no longer match. Reload and verify the linked account.',
    );
  }
  const existing = await findPhoneUser(repo, next);
  if (existing && existing.id !== user.id)
    throw new ConflictException('This mobile number is already registered');
  const change = { from: user.mobileNumber, to: next };
  user.mobileNumber = next;
  user.updatedAt = new Date();
  await repo.save(user);
  return change;
}

export function rethrowPhoneConflict(error: unknown): never {
  const failure = error as { code?: string; driverError?: { code?: string } };
  if (failure?.code === '23505' || failure?.driverError?.code === '23505')
    throw new ConflictException('This mobile number is already registered');
  throw error;
}
