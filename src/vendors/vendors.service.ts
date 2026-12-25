import {
  Injectable,
  ForbiddenException,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { randomUUID } from 'crypto';
import { Vendor } from '../database/entities/vendor.entity';
import { AmcContract } from '../database/entities/amc-contract.entity';
import { CreateVendorDto, UpdateVendorDto } from './dto/vendor.dto';
import { CreateAmcContractDto, UpdateAmcContractDto } from './dto/amc-contract.dto';

@Injectable()
export class VendorsService {
  constructor(private readonly dataSource: DataSource) {}

  private resolveOrgId(orgContext: any): string {
    const orgId =
      orgContext?.targetOrganizationId ??
      orgContext?.organizationId ??
      orgContext?.organization_id;
    if (!orgId) {
      throw new ForbiddenException('Organization context is required');
    }
    return orgId;
  }

  // --- VENDORS ---

  async findAllVendors(orgContext: any): Promise<Vendor[]> {
    const orgId = this.resolveOrgId(orgContext);
    const repo = this.dataSource.getRepository(Vendor);
    return repo.find({
      where: { organization_id: orgId },
      order: { created_at: 'ASC' },
    });
  }

  async createVendor(dto: CreateVendorDto, orgContext: any): Promise<Vendor> {
    const orgId = this.resolveOrgId(orgContext);
    const repo = this.dataSource.getRepository(Vendor);

    const vendor = repo.create({
      id: randomUUID(),
      organization_id: orgId,
      name: dto.name,
      service_category: dto.service_category,
      contact_person: dto.contact_person,
      phone: dto.phone,
      email: dto.email || null,
      sla: dto.sla || '24 Hours',
      status: dto.status || 'Active',
      notes: dto.notes || null,
    });

    return repo.save(vendor);
  }

  async updateVendor(id: string, dto: UpdateVendorDto, orgContext: any): Promise<Vendor> {
    const orgId = this.resolveOrgId(orgContext);
    const repo = this.dataSource.getRepository(Vendor);

    const vendor = await repo.findOne({ where: { id, organization_id: orgId } });
    if (!vendor) {
      throw new NotFoundException('Vendor not found or access denied');
    }

    if (dto.name !== undefined) vendor.name = dto.name;
    if (dto.service_category !== undefined) vendor.service_category = dto.service_category;
    if (dto.contact_person !== undefined) vendor.contact_person = dto.contact_person;
    if (dto.phone !== undefined) vendor.phone = dto.phone;
    if (dto.email !== undefined) vendor.email = dto.email;
    if (dto.sla !== undefined) vendor.sla = dto.sla;
    if (dto.status !== undefined) vendor.status = dto.status;
    if (dto.notes !== undefined) vendor.notes = dto.notes;
    vendor.updated_at = new Date();

    return repo.save(vendor);
  }

  async deleteVendor(id: string, orgContext: any): Promise<{ deleted: boolean }> {
    const orgId = this.resolveOrgId(orgContext);
    const repo = this.dataSource.getRepository(Vendor);

    const vendor = await repo.findOne({ where: { id, organization_id: orgId } });
    if (!vendor) {
      throw new NotFoundException('Vendor not found or access denied');
    }

    // Check if contract depends on this vendor
    const contractsCount = await this.dataSource.getRepository(AmcContract).count({
      where: { vendor_id: id, organization_id: orgId },
    });
    if (contractsCount > 0) {
      throw new BadRequestException('Cannot delete vendor with existing AMC contracts. Delete or reassign contracts first.');
    }

    await repo.remove(vendor);
    return { deleted: true };
  }

  // --- AMC CONTRACTS ---

  async findAllContracts(orgContext: any): Promise<AmcContract[]> {
    const orgId = this.resolveOrgId(orgContext);
    const repo = this.dataSource.getRepository(AmcContract);
    return repo.find({
      where: { organization_id: orgId },
      relations: { vendor: true },
      order: { created_at: 'DESC' },
    });
  }

  async createContract(dto: CreateAmcContractDto, orgContext: any): Promise<AmcContract> {
    const orgId = this.resolveOrgId(orgContext);

    // Validate vendor exists and belongs to the SAME organization
    const vendor = await this.dataSource.getRepository(Vendor).findOne({
      where: { id: dto.vendor_id, organization_id: orgId },
    });
    if (!vendor) {
      throw new ForbiddenException('Invalid vendor or cross-organization vendor reference is forbidden');
    }

    // Validate dates
    if (new Date(dto.end_date) < new Date(dto.start_date)) {
      throw new BadRequestException('Contract end date cannot be earlier than start date');
    }

    const repo = this.dataSource.getRepository(AmcContract);
    const contract = repo.create({
      id: randomUUID(),
      organization_id: orgId,
      vendor_id: dto.vendor_id,
      contract_name: dto.contract_name,
      contract_type: dto.contract_type || 'Comprehensive',
      start_date: dto.start_date,
      end_date: dto.end_date,
      amount: dto.amount ?? 0,
      status: dto.status || 'Active',
      service_coverage: dto.service_coverage || null,
      renewal_notes: dto.renewal_notes || null,
    });

    const saved = await repo.save(contract);
    return repo.findOne({ where: { id: saved.id }, relations: { vendor: true } }) as Promise<AmcContract>;
  }

  async updateContract(id: string, dto: UpdateAmcContractDto, orgContext: any): Promise<AmcContract> {
    const orgId = this.resolveOrgId(orgContext);
    const repo = this.dataSource.getRepository(AmcContract);

    const contract = await repo.findOne({ where: { id, organization_id: orgId } });
    if (!contract) {
      throw new NotFoundException('AMC contract not found or access denied');
    }

    if (dto.vendor_id) {
      const vendor = await this.dataSource.getRepository(Vendor).findOne({
        where: { id: dto.vendor_id, organization_id: orgId },
      });
      if (!vendor) {
        throw new ForbiddenException('Invalid vendor or cross-organization vendor reference is forbidden');
      }
      contract.vendor_id = dto.vendor_id;
    }

    const start = dto.start_date ?? contract.start_date;
    const end = dto.end_date ?? contract.end_date;
    if (new Date(end) < new Date(start)) {
      throw new BadRequestException('Contract end date cannot be earlier than start date');
    }

    if (dto.contract_name !== undefined) contract.contract_name = dto.contract_name;
    if (dto.contract_type !== undefined) contract.contract_type = dto.contract_type;
    if (dto.start_date !== undefined) contract.start_date = dto.start_date;
    if (dto.end_date !== undefined) contract.end_date = dto.end_date;
    if (dto.amount !== undefined) contract.amount = dto.amount;
    if (dto.status !== undefined) contract.status = dto.status;
    if (dto.service_coverage !== undefined) contract.service_coverage = dto.service_coverage;
    if (dto.renewal_notes !== undefined) contract.renewal_notes = dto.renewal_notes;
    contract.updated_at = new Date();

    await repo.save(contract);
    return repo.findOne({ where: { id: contract.id }, relations: { vendor: true } }) as Promise<AmcContract>;
  }

  async deleteContract(id: string, orgContext: any): Promise<{ deleted: boolean }> {
    const orgId = this.resolveOrgId(orgContext);
    const repo = this.dataSource.getRepository(AmcContract);

    const contract = await repo.findOne({ where: { id, organization_id: orgId } });
    if (!contract) {
      throw new NotFoundException('AMC contract not found or access denied');
    }

    await repo.remove(contract);
    return { deleted: true };
  }
}
