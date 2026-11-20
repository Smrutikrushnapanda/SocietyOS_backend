import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { DataSource, Repository, type EntityManager } from 'typeorm';
import { AdminUser } from '../database/entities/admin-user.entity';
import { RoleMaster } from '../database/entities/role-master.entity';
import { User } from '../database/entities/user.entity';
import { UserRole } from '../database/entities/user-role.entity';
import { Organization } from '../database/entities/organization.entity';
import { StaffMember } from '../database/entities/staff-member.entity';
import {
  canonicalPhone,
  changeUserPhone,
  findPhoneUser,
  rethrowPhoneConflict,
} from '../auth/phone-identity';
import type { OrganizationContext } from '../organization/organization-context.service';
import {
  CreateAdminUserDto,
  UpdateAdminUserDto,
  normalizeEmail,
  normalizeWhatsappNumber,
} from './dto/admin-user.dto';

@Injectable()
export class AdminUserService {
  private adminUserRepository: Repository<AdminUser>;
  private roleRepository: Repository<RoleMaster>;

  constructor(private readonly dataSource: DataSource) {
    this.adminUserRepository = this.dataSource.getRepository(AdminUser);
    this.roleRepository = this.dataSource.getRepository(RoleMaster);
  }

  async create(dto: CreateAdminUserDto): Promise<AdminUser> {
    const normalizedMail = normalizeEmail(dto.email);
    const normalizedPhone = normalizeWhatsappNumber(dto.whatsappNumber);

    // Verify role exists and strictly enforce SOCIETY_ADMIN restriction
    const role = await this.roleRepository.findOne({
      where: { id: dto.roleId },
    });
    if (!role) {
      throw new BadRequestException(
        `Role with ID "${dto.roleId}" does not exist in role_master`,
      );
    }

    if (role.name !== 'SOCIETY_ADMIN') {
      throw new BadRequestException(
        `Invalid role: Admin accounts can only be provisioned with the SOCIETY_ADMIN role. Role "${role.name}" is not permitted.`,
      );
    }

    // Check unique email
    const existingEmail = await this.adminUserRepository.findOne({
      where: { email: normalizedMail },
    });
    if (existingEmail) {
      throw new ConflictException(
        `Admin user with email "${normalizedMail}" already exists`,
      );
    }

    // Check unique WhatsApp number
    const existingPhone = await this.adminUserRepository.findOne({
      where: { whatsappNumber: normalizedPhone },
    });
    if (existingPhone) {
      throw new ConflictException(
        `Admin user with WhatsApp number "${normalizedPhone}" already exists`,
      );
    }

    const adminUser = this.adminUserRepository.create({
      fullName: dto.fullName.trim(),
      email: normalizedMail,
      whatsappNumber: normalizedPhone,
      roleId: dto.roleId,
    });

    const saved = await this.adminUserRepository.save(adminUser);
    return this.findOne(saved.id);
  }

  async findAll(): Promise<AdminUser[]> {
    return this.adminUserRepository.find({
      order: { createdAt: 'DESC' },
      relations: { role: true },
    });
  }

  async findOne(id: string): Promise<AdminUser> {
    const adminUser = await this.adminUserRepository.findOne({
      where: { id },
      relations: { role: true },
    });
    if (!adminUser) {
      throw new NotFoundException(`Admin user with ID "${id}" not found`);
    }
    return adminUser;
  }

  private async authorizeIdentityEdit(
    manager: EntityManager,
    user: User | null,
    context: OrganizationContext,
  ): Promise<string> {
    const orgId = context?.targetOrganizationId ?? context?.organizationId;
    if (
      !context?.userId ||
      !orgId ||
      !(await manager
        .getRepository(Organization)
        .findOneBy({ id: orgId, isActive: true }))
    ) {
      throw new ForbiddenException('An authorized target society is required');
    }
    const memberships = manager.getRepository(UserRole);
    const roles = manager.getRepository(RoleMaster);
    let platformAdmin = false;
    let societyAdmin = false;
    for (const membership of await memberships.findBy({
      userId: context.userId,
    })) {
      const role = await roles.findOneBy({ id: membership.roleId });
      if (!role || !role.isActive) continue;
      if (membership.organization_id === null && role.name === 'SUPER_ADMIN')
        platformAdmin = true;
      if (membership.organization_id === orgId && role.name === 'SOCIETY_ADMIN')
        societyAdmin = true;
    }
    if (!platformAdmin && (!societyAdmin || user?.id !== context.userId)) {
      throw new ForbiddenException(
        'Only SUPER_ADMIN can edit another administrator account',
      );
    }
    if (user) {
      const membership = await memberships.findOneBy({
        userId: user.id,
        organization_id: orgId,
      });
      const role = membership
        ? await roles.findOneBy({ id: membership.roleId })
        : null;
      if (!role?.isActive || role.name !== 'SOCIETY_ADMIN')
        throw new ForbiddenException(
          'Administrator does not belong to the selected society',
        );
    }
    return orgId;
  }

  async update(
    id: string,
    dto: UpdateAdminUserDto,
    context: OrganizationContext,
  ): Promise<AdminUser> {
    try {
      return await this.dataSource.transaction(async (manager) => {
        const admins = manager.getRepository(AdminUser);
        const roles = manager.getRepository(RoleMaster);
        const original = await admins.findOne({ where: { id } });
        if (!original)
          throw new NotFoundException(`Admin user with ID "${id}" not found`);
        const user = await findPhoneUser(
          manager.getRepository(User),
          original.whatsappNumber,
        );
        const orgId = await this.authorizeIdentityEdit(manager, user, context);
        if (
          dto.whatsappNumber !== undefined &&
          user &&
          canonicalPhone(dto.whatsappNumber) !==
            canonicalPhone(original.whatsappNumber)
        ) {
          await changeUserPhone(
            manager,
            user.id,
            dto.whatsappNumber,
            original.whatsappNumber,
          );
          await manager.getRepository(StaffMember).update(
            { user_id: user.id, organization_id: orgId },
            {
              phone: canonicalPhone(dto.whatsappNumber),
              updated_at: new Date(),
            },
          );
        }
        const adminUser = await admins.findOne({
          where: { id },
          lock: { mode: 'pessimistic_write' },
        });
        if (!adminUser || adminUser.whatsappNumber !== original.whatsappNumber)
          throw new ConflictException(
            'Administrator changed. Reload and try again.',
          );

        if (dto.roleId !== undefined && dto.roleId !== adminUser.roleId) {
          const role = await roles.findOne({
            where: { id: dto.roleId },
          });
          if (!role) {
            throw new BadRequestException(
              `Role with ID "${dto.roleId}" does not exist in role_master`,
            );
          }
          if (role.name !== 'SOCIETY_ADMIN') {
            throw new BadRequestException(
              `Invalid role: Admin accounts can only be provisioned with the SOCIETY_ADMIN role. Role "${role.name}" is not permitted.`,
            );
          }
          adminUser.roleId = dto.roleId;
        }

        if (dto.email !== undefined) {
          const normalizedMail = normalizeEmail(dto.email);
          if (normalizedMail !== adminUser.email) {
            const existingEmail = await admins.findOne({
              where: { email: normalizedMail },
            });
            if (existingEmail && existingEmail.id !== id) {
              throw new ConflictException(
                `Admin user with email "${normalizedMail}" already exists`,
              );
            }
            adminUser.email = normalizedMail;
          }
        }

        if (dto.whatsappNumber !== undefined) {
          const normalizedPhone = normalizeWhatsappNumber(dto.whatsappNumber);
          if (normalizedPhone !== adminUser.whatsappNumber) {
            const existingPhone = await admins.findOne({
              where: { whatsappNumber: normalizedPhone },
            });
            if (existingPhone && existingPhone.id !== id) {
              throw new ConflictException(
                `Admin user with WhatsApp number "${normalizedPhone}" already exists`,
              );
            }
            adminUser.whatsappNumber = normalizedPhone;
          }
        }

        if (dto.fullName !== undefined) {
          adminUser.fullName = dto.fullName.trim();
        }

        await admins.save(adminUser);
        return (await admins.findOne({
          where: { id },
          relations: { role: true },
        }))!;
      });
    } catch (error) {
      rethrowPhoneConflict(error);
    }
  }

  async delete(id: string): Promise<{ success: boolean; message: string }> {
    const adminUser = await this.findOne(id);
    await this.adminUserRepository.delete(id);
    return {
      success: true,
      message: `Admin user "${adminUser.fullName}" deleted successfully`,
    };
  }
}
