import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'crypto';
import { DataSource, EntityManager, IsNull } from 'typeorm';
import { Organization } from '../database/entities/organization.entity';
import { User } from '../database/entities/user.entity';
import { UserRole } from '../database/entities/user-role.entity';
import { Role } from '../database/entities/role.entity';
import { AuthService, hashPassword } from '../auth/auth.service';
import { canonicalPhone, changeUserPhone, findPhoneUser, rethrowPhoneConflict } from '../auth/phone-identity';
import { AdminUser } from '../database/entities/admin-user.entity';
import { normalizeWhatsappNumber } from '../role-admin-menu/dto/admin-user.dto';
import { OrganizationContext } from './organization-context.service';
import { ChangeServiceDto, OnboardOrganizationDto, EditOrganizationDto } from './dto/onboard-organization.dto';
import { indiaToday, remainingDays, serviceEnd } from './service-validity';

type IdentityUpload = { originalname: string; mimetype: string; buffer: Buffer };
const safeMetadata = `o.organization_id AS "organizationId", o.representative_name AS "representativeName",
  o.representative_role AS "representativeRole", o.representative_mobile AS "representativeMobile",
  o.representative_email AS "representativeEmail", o.admin_user_id AS "adminUserId", o.admin_name AS "adminName",
  u.mobilenumber AS "adminMobile", o.identity_name AS "identityName", o.identity_size AS "identitySize"`;
function encryptionKey() {
  const key = process.env.ORG_IDENTITY_ENCRYPTION_KEY;
  if (!key || !/^[a-f0-9]{64}$/i.test(key)) throw new ServiceUnavailableException('Private identity storage is not configured. Contact platform support.');
  return Buffer.from(key, 'hex');
}
export function validateIdentity(file?: IdentityUpload) {
  if (!file?.buffer?.length) throw new BadRequestException('An identity document is required.');
  const { buffer, mimetype } = file;
  if (buffer.length > 5 * 1024 * 1024) throw new BadRequestException('Identity document must be 5 MB or smaller.');
  const type = buffer.subarray(0,5).toString() === '%PDF-' ? 'application/pdf' :
    buffer.subarray(0,3).equals(Buffer.from([255,216,255])) ? 'image/jpeg' :
    buffer.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ? 'image/png' : '';
  if (!type || mimetype !== type) throw new BadRequestException('Upload a valid PDF, JPG or PNG identity document.');
  const name = file.originalname.split(/[\\/]/).pop()?.replace(/[\x00-\x1f\x7f]/g,'').slice(0,255) || 'identity-document';
  return { name, type, size: buffer.length, buffer };
}
function protectIdentity(file: IdentityUpload) {
  const validated = validateIdentity(file);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(validated.buffer), cipher.final()]);
  return { ...validated, encrypted: Buffer.concat([iv, cipher.getAuthTag(), encrypted]) };
}
function revealIdentity(encrypted: Buffer) {
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), encrypted.subarray(0,12));
  decipher.setAuthTag(encrypted.subarray(12,28));
  return Buffer.concat([decipher.update(encrypted.subarray(28)), decipher.final()]);
}
const indianMobile = (value: string) => {
  const phone = canonicalPhone(value);
  if (!/^[6-9]\d{9}$/.test(phone)) throw new BadRequestException('Enter a valid 10-digit Indian mobile number.');
  return phone;
};
const nonblank = (value: string) => {
  if (!value?.trim()) throw new BadRequestException('Complete all required fields.');
  return value.trim();
};

@Injectable()
export class PlatformOnboardingService {
  constructor(private readonly db: DataSource, private readonly auth: AuthService) {}
  private platform(context: OrganizationContext) {
    if (!context.isSuperAdmin) throw new ForbiddenException('Platform administrator access required.');
  }
  private async org(id: string, manager: EntityManager = this.db.manager, lock = false) {
    const organization = await manager.getRepository(Organization).findOne({ where: { id }, ...(lock ? {lock:{mode:'pessimistic_write' as const}} : {}) });
    if (!organization) throw new NotFoundException('Organization not found.');
    return organization;
  }
  async list(context: OrganizationContext) {
    this.platform(context);
    const [orgs, metadata] = await Promise.all([
      this.db.getRepository(Organization).find({order:{name:'ASC'}}),
      this.db.query(`SELECT ${safeMetadata} FROM organization_onboarding o JOIN users u ON u.id=o.admin_user_id`),
    ]);
    const byId = new Map(metadata.map((item: any)=>[item.organizationId,item]));
    return orgs.map(org=>({...org,onboarding:byId.get(org.id)??null}));
  }
  private async code(manager: EntityManager, today: string) {
    // Sequence provides concurrency-safe allocation; skip any manually issued legacy code.
    for (;;) {
      const [row] = await manager.query("SELECT nextval('society_identifier_seq')::text AS sequence");
      const code = `SOC-${today.slice(0,4)}-${row.sequence.padStart(5,'0')}`;
      if (!await manager.getRepository(Organization).exists({where:{identifier:code}})) return code;
    }
  }
  async create(dto: OnboardOrganizationDto, file: IdentityUpload, context: OrganizationContext) {
    this.platform(context);
    const identity = protectIdentity(file);
    const mobile = indianMobile(dto.adminMobile);
    const repMobile = indianMobile(dto.representativeMobile);
    const today = indiaToday();
    const end = serviceEnd(dto.servicePlan,today,dto.serviceEndDate);
    try {
      return await this.db.transaction(async manager => {
        // Same canonical phone is serialized even across concurrent onboarding.
        await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [mobile]);
        const users = manager.getRepository(User);
        const existingAccount = await findPhoneUser(users,mobile);
        if (existingAccount && await manager.getRepository(UserRole).existsBy({ userId: existingAccount.id, organization_id: IsNull() })) {
          throw new ConflictException('Platform accounts cannot be linked to a society.');
        }
        if (existingAccount && dto.password) throw new ConflictException('This mobile already has an account. Leave the password empty to reuse its existing credentials.');
        if (!existingAccount && !dto.password) throw new BadRequestException('Set an initial password for the new administrator.');
        const role = await manager.getRepository(Role).findOneBy({name:'SOCIETY_ADMIN',isActive:true});
        if (!role) throw new ServiceUnavailableException('Society administrator role is unavailable.');
        const org = await manager.getRepository(Organization).save({
          id:randomUUID(), name:nonblank(dto.name), identifier:await this.code(manager,today), address:nonblank(dto.address),
          isActive:true, serviceStartDate:today, serviceEndDate:end, servicePlan:dto.servicePlan, featurePlan:dto.featurePlan ?? 'COMPLETE',
        });
        const account = existingAccount ?? await users.save({id:randomUUID(),mobileNumber:mobile,passwordHash:hashPassword(dto.password!),isAuthenticated:false});
        await manager.getRepository(UserRole).save({userId:account.id,roleId:role.id,organization_id:org.id});
        await manager.query(`INSERT INTO organization_onboarding
          (organization_id,representative_name,representative_role,representative_mobile,representative_email,admin_user_id,admin_name,identity_name,identity_type,identity_size,identity_encrypted)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [
          org.id,nonblank(dto.representativeName),dto.representativeRole,repMobile,dto.representativeEmail.trim(),account.id,nonblank(dto.adminName),identity.name,identity.type,identity.size,identity.encrypted,
        ]);
        return {id:org.id,identifier:org.identifier};
      });
    } catch(error) { rethrowPhoneConflict(error); }
  }
  private applyServiceTerm(org: Organization, dto: ChangeServiceDto) {
    const today=indiaToday();
    const anchor=org.serviceEndDate && org.serviceEndDate>today ? org.serviceEndDate : today;
    const end=serviceEnd(dto.servicePlan,anchor,dto.serviceEndDate);
    if (org.serviceEndDate && end<=org.serviceEndDate) throw new BadRequestException('The new expiry must extend the existing service period.');
    org.serviceStartDate=org.serviceStartDate??indiaToday(org.createdAt);
    org.serviceEndDate=end;
    org.servicePlan=dto.servicePlan;
  }

  async update(id: string, dto: EditOrganizationDto, file: IdentityUpload | undefined, context: OrganizationContext) {
    this.platform(context);
    const repMobile = indianMobile(dto.representativeMobile);
    const adminMobile = indianMobile(dto.adminMobile);
    const identity = file ? protectIdentity(file) : null;
    if (dto.password !== undefined && (typeof dto.password!=='string'||dto.password.length<8||dto.password.length>128)) {
      throw new BadRequestException('Password must contain 8–128 characters.');
    }
    const newHash = dto.password === undefined ? null : hashPassword(dto.password);
    let changedUser: string | null = null;
    try {
      await this.db.transaction(async manager => {
        const organization = await this.org(id,manager,true);
        const [existing] = await manager.query('SELECT admin_user_id FROM organization_onboarding WHERE organization_id=$1',[id]);
        const users = manager.getRepository(User);
        const memberships = manager.getRepository(UserRole);
        const memberFilter = {organization_id:id,role:{name:'SOCIETY_ADMIN',isActive:true}};
        if (!existing && !identity) throw new BadRequestException('Upload an identity document to complete this organization record.');
        if (!organization.serviceEndDate && !dto.servicePlan) throw new BadRequestException('Choose the initial service validity.');
        if (dto.servicePlan) this.applyServiceTerm(organization,{servicePlan:dto.servicePlan,serviceEndDate:dto.serviceEndDate});

        let adminId: string | undefined = existing?.admin_user_id;
        if (adminId && dto.adminUserId && dto.adminUserId!==adminId) throw new ConflictException('The linked administrator changed. Reload the organization.');
        if (!adminId) {
          const current = await memberships.find({where:memberFilter,relations:{role:true}});
          if (current.length) {
            const selected = dto.adminUserId ?? (current.length===1 ? current[0].userId : undefined);
            if (!selected || !current.some(row=>row.userId===selected)) throw new BadRequestException('Select an existing administrator of this organization.');
            adminId=selected;
          } else {
            if (dto.adminUserId) throw new ConflictException('The selected administrator is no longer assigned. Reload the organization.');
            await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))',[adminMobile]);
            const existingAccount = await findPhoneUser(users,adminMobile);
            if (existingAccount && await memberships.existsBy({ userId: existingAccount.id, organization_id: IsNull() })) throw new ConflictException('Platform accounts cannot be linked to a society.');
            if (existingAccount && await memberships.existsBy({ userId: existingAccount.id, organization_id: id })) throw new ConflictException('This account already has a role in this society.');
            if (existingAccount && newHash) throw new ConflictException('This mobile already has an account. Leave the password empty to reuse its existing credentials.');
            if (!existingAccount && !newHash) throw new BadRequestException('Set a password for the new administrator.');
            const role=await manager.getRepository(Role).findOneBy({name:'SOCIETY_ADMIN',isActive:true});
            if (!role) throw new ServiceUnavailableException('Society administrator role is unavailable.');
            const account=existingAccount ?? await users.save({id:randomUUID(),mobileNumber:adminMobile,passwordHash:newHash!,isAuthenticated:false});
            await memberships.save({userId:account.id,roleId:role.id,organization_id:id});
            adminId=account.id;
          }
        }

        // Never let an edit transfer a login or change credentials belonging to another society.
        const account=await users.findOne({where:{id:adminId},lock:{mode:'pessimistic_write'}});
        if (!account || !await memberships.findOne({where:{...memberFilter,userId:adminId},relations:{role:true}})) {
          throw new ConflictException('The selected account is no longer an active administrator of this organization.');
        }
        const mobileChanged=canonicalPhone(account.mobileNumber)!==adminMobile;
        const passwordChanged=!!newHash && account.passwordHash!==newHash;
        if (mobileChanged || passwordChanged) {
          if (await memberships.countBy({userId:adminId})!==1) throw new ConflictException('This login has other memberships. Use its own credential recovery process.');
          if (mobileChanged) {
            await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))',[adminMobile]);
            const oldPhone=account.mobileNumber;
            const profile=await manager.getRepository(AdminUser).findOne({where:[{whatsappNumber:normalizeWhatsappNumber(oldPhone)},{whatsappNumber:oldPhone}]});
            await changeUserPhone(manager,adminId,adminMobile,oldPhone);
            if(profile){
              profile.whatsappNumber=normalizeWhatsappNumber(adminMobile);
              await manager.getRepository(AdminUser).save(profile);
            }
          }
          if (passwordChanged) await users.update(adminId,{passwordHash:newHash,updatedAt:new Date()});
          changedUser=adminId;
        }
        if (dto.featurePlan !== undefined) organization.featurePlan=dto.featurePlan;
        organization.name=nonblank(dto.name);
        organization.address=nonblank(dto.address);
        organization.updatedAt=new Date();
        if (!organization.identifier) organization.identifier=await this.code(manager,indiaToday());
        await manager.getRepository(Organization).save(organization);
        if (existing) {
          await manager.query(`UPDATE organization_onboarding SET representative_name=$2, representative_role=$3, representative_mobile=$4,
            representative_email=$5, admin_name=$6, updated_at=now() WHERE organization_id=$1`,[
            id,nonblank(dto.representativeName),dto.representativeRole,repMobile,dto.representativeEmail.trim(),nonblank(dto.adminName),
          ]);
          if (identity) await manager.query('UPDATE organization_onboarding SET identity_name=$2,identity_type=$3,identity_size=$4,identity_encrypted=$5 WHERE organization_id=$1',[id,identity.name,identity.type,identity.size,identity.encrypted]);
        } else {
          if (!identity) throw new BadRequestException('Identity document is required.');
          await manager.query(`INSERT INTO organization_onboarding
            (organization_id,representative_name,representative_role,representative_mobile,representative_email,admin_user_id,admin_name,identity_name,identity_type,identity_size,identity_encrypted)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,[
            id,nonblank(dto.representativeName),dto.representativeRole,repMobile,dto.representativeEmail.trim(),adminId,nonblank(dto.adminName),identity.name,identity.type,identity.size,identity.encrypted,
          ]);
        }
      });
    } catch(error) { rethrowPhoneConflict(error); }
    if(changedUser) await this.auth.revokePlatformManagedSessions(changedUser);
    return {id};
  }
  async identity(id: string, context: OrganizationContext) {
    this.platform(context);
    const [row] = await this.db.query('SELECT identity_type,identity_name,identity_encrypted FROM organization_onboarding WHERE organization_id=$1',[id]);
    if (!row) throw new NotFoundException('Identity document not found.');
    return {name:row.identity_name as string,type:row.identity_type as string,buffer:revealIdentity(row.identity_encrypted)};
  }
  async resetPassword(id: string, userId: string, password: string, context: OrganizationContext) {
    this.platform(context);
    const membership = await this.db.getRepository(UserRole).findOne({where:{organization_id:id,userId,role:{name:'SOCIETY_ADMIN',isActive:true}},relations:{role:true}});
    if (!membership) throw new NotFoundException('Society administrator not found.');
    // A global login password must not silently affect another organization.
    const count = await this.db.getRepository(UserRole).countBy({userId});
    if (count !== 1) throw new ConflictException('This account has other memberships. Use its own password recovery process.');
    await this.auth.resetPlatformManagedPassword(userId,password);
    return {success:true};
  }
  async renew(id: string, dto: ChangeServiceDto, context: OrganizationContext) {
    this.platform(context);
    return this.db.transaction(async manager => {
      const org = await this.org(id,manager,true);
      this.applyServiceTerm(org,dto);
      org.updatedAt=new Date();
      return manager.getRepository(Organization).save(org);
    });
  }
  async claimReminder(context: OrganizationContext) {
    if (context.isSuperAdmin || !context.organizationId || !context.userId) throw new ForbiddenException('Society administrator access required.');
    const membership = await this.db.getRepository(UserRole).findOne({where:{userId:context.userId,organization_id:context.organizationId,role:{name:'SOCIETY_ADMIN',isActive:true}},relations:{role:true}});
    if (!membership) throw new ForbiddenException('Society administrator access required.');
    const org = await this.org(context.organizationId);
    const today=indiaToday();
    const days=org.serviceEndDate ? remainingDays(org.serviceEndDate,today) : null;
    if (days===null || days<0 || days>30) return {show:false,daysRemaining:days,endDate:org.serviceEndDate};
    const rows=await this.db.query('INSERT INTO organization_service_reminders(organization_id,user_id,reminder_date) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING reminder_date',[org.id,context.userId,today]);
    return {show:rows.length===1,daysRemaining:days,endDate:org.serviceEndDate};
  }
}
