import {
  Injectable,
  ForbiddenException,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { DataSource, IsNull } from 'typeorm';
import { randomUUID } from 'crypto';
import { ParkingSlot } from '../database/entities/parking-slot.entity';
import { Flat } from '../database/entities/flat.entity';
import { Resident } from '../database/entities/resident.entity';
import { Vehicle } from '../database/entities/vehicle.entity';
import { CreateParkingSlotDto } from './dto/create-parking-slot.dto';
import { UpdateParkingSlotDto } from './dto/update-parking-slot.dto';
import { OrganizationContext } from '../organization/organization-context.service';

@Injectable()
export class ParkingService {
  constructor(private readonly dataSource: DataSource) {}

  private get parkingRepository() {
    return this.dataSource.getRepository(ParkingSlot);
  }

  // Never include resident-owned or assigned parking in the gate workflow.
  private visitorBayScope(orgContext: OrganizationContext) {
    return {
      organization_id: this.resolveOrgId(orgContext),
      flat_id: IsNull(),
      resident_id: IsNull(),
      vehicle_id: IsNull(),
    };
  }

  async findVisitorBays(orgContext: OrganizationContext) {
    return this.parkingRepository.find({
      where: this.visitorBayScope(orgContext),
      select: {
        id: true, slot_number: true, zone: true, slot_type: true,
        status: true, visitor_vehicle_plate: true,
      },
      order: { zone: 'ASC', slot_number: 'ASC' },
    });
  }

  private normalizePlate(value: string): string {
    const plate = typeof value === 'string' ? value.toUpperCase().replace(/[\s-]/g, '') : '';
    if (!/^(?:[A-Z]{2}[0-9]{1,2}[A-Z]{0,3}[0-9]{4}|[0-9]{2}BH[0-9]{4}[A-Z]{1,2})$/.test(plate)) {
      throw new BadRequestException('Enter a valid Indian vehicle registration number');
    }
    return plate;
  }

  async occupyVisitorBay(id: string, vehiclePlate: string, orgContext: OrganizationContext) {
    const plate = this.normalizePlate(vehiclePlate);
    try {
      const result = await this.parkingRepository.update({
        ...this.visitorBayScope(orgContext), id,
        status: 'AVAILABLE', visitor_vehicle_plate: IsNull(),
      }, {
        status: 'OCCUPIED', visitor_vehicle_plate: plate, updatedAt: new Date(),
      });
      if (result.affected !== 1) throw new ConflictException('Visitor bay is no longer available');
      return { id, status: 'OCCUPIED', visitor_vehicle_plate: plate };
    } catch (error) {
      if ((error as { code?: string })?.code === '23505') {
        throw new ConflictException('This vehicle already occupies a visitor bay');
      }
      throw error;
    }
  }

  async releaseVisitorBay(id: string, vehiclePlate: string, orgContext: OrganizationContext) {
    const plate = this.normalizePlate(vehiclePlate);
    const result = await this.parkingRepository.update({
      ...this.visitorBayScope(orgContext), id,
      status: 'OCCUPIED', visitor_vehicle_plate: plate,
    }, {
      status: 'AVAILABLE', visitor_vehicle_plate: null, updatedAt: new Date(),
    });
    if (result.affected !== 1) throw new ConflictException('Visitor bay occupancy has changed');
    return { id, status: 'AVAILABLE', visitor_vehicle_plate: null };
  }

  private get flatRepository() {
    return this.dataSource.getRepository(Flat);
  }

  private get residentRepository() {
    return this.dataSource.getRepository(Resident);
  }

  private get vehicleRepository() {
    return this.dataSource.getRepository(Vehicle);
  }

  private resolveOrgId(orgContext: OrganizationContext): string {
    const orgId = orgContext.isSuperAdmin
      ? orgContext.targetOrganizationId
      : orgContext.organizationId;
    if (!orgId) {
      throw new ForbiddenException('Organization context is required');
    }
    return orgId;
  }

  async findAll(orgContext: OrganizationContext): Promise<ParkingSlot[]> {
    const orgId = this.resolveOrgId(orgContext);
    return this.parkingRepository.find({
      where: { organization_id: orgId },
      relations: { flat: true, resident: { user: true }, vehicle: true },
      order: { zone: 'ASC', slot_number: 'ASC' },
    });
  }

  async findOne(
    id: string,
    orgContext: OrganizationContext,
  ): Promise<ParkingSlot> {
    const orgId = this.resolveOrgId(orgContext);
    const slot = await this.parkingRepository.findOne({
      where: { id, organization_id: orgId },
      relations: { flat: true, resident: { user: true }, vehicle: true },
    });
    if (!slot) {
      throw new NotFoundException(`Parking slot with ID ${id} not found`);
    }
    return slot;
  }

  async create(
    dto: CreateParkingSlotDto,
    orgContext: OrganizationContext,
  ): Promise<ParkingSlot> {
    const orgId = this.resolveOrgId(orgContext);

    if (dto.flat_id) {
      const flat = await this.flatRepository.findOneBy({
        id: dto.flat_id,
        organization_id: orgId,
      });
      if (!flat) {
        throw new NotFoundException('Flat not found in active organization');
      }
    }

    if (dto.resident_id) {
      const resident = await this.residentRepository.findOneBy({
        id: dto.resident_id,
        organization_id: orgId,
      });
      if (!resident) {
        throw new NotFoundException(
          'Resident not found in active organization',
        );
      }
    }

    if (dto.vehicle_id) {
      const vehicle = await this.vehicleRepository.findOneBy({
        id: dto.vehicle_id,
        organization_id: orgId,
      });
      if (!vehicle) {
        throw new NotFoundException('Vehicle not found in active organization');
      }
    }

    let status = dto.status || 'AVAILABLE';
    if (!dto.status && (dto.flat_id || dto.resident_id || dto.vehicle_id)) {
      status = 'OCCUPIED';
    }

    const slot = this.parkingRepository.create({
      id: randomUUID(),
      organization_id: orgId,
      slot_number: dto.slot_number.toUpperCase().trim(),
      zone: dto.zone || 'A',
      slot_type: dto.slot_type || '4W',
      status,
      flat_id: dto.flat_id || null,
      resident_id: dto.resident_id || null,
      vehicle_id: dto.vehicle_id || null,
    });

    const saved = await this.parkingRepository.save(slot);
    return this.findOne(saved.id, orgContext);
  }

  async update(
    id: string,
    dto: UpdateParkingSlotDto,
    orgContext: OrganizationContext,
  ): Promise<ParkingSlot> {
    const slot = await this.findOne(id, orgContext);
    const orgId = slot.organization_id;

    if (slot.visitor_vehicle_plate) {
      if (dto.flat_id || dto.resident_id || dto.vehicle_id ||
          (dto.status !== undefined && dto.status !== 'OCCUPIED')) {
        throw new ConflictException('Release the visitor vehicle before changing the bay assignment or status');
      }
    }

    if (dto.flat_id !== undefined) {
      if (dto.flat_id) {
        const flat = await this.flatRepository.findOneBy({
          id: dto.flat_id,
          organization_id: orgId,
        });
        if (!flat) {
          throw new NotFoundException('Flat not found in active organization');
        }
      }
      slot.flat_id = dto.flat_id || null;
    }

    if (dto.resident_id !== undefined) {
      if (dto.resident_id) {
        const resident = await this.residentRepository.findOneBy({
          id: dto.resident_id,
          organization_id: orgId,
        });
        if (!resident) {
          throw new NotFoundException(
            'Resident not found in active organization',
          );
        }
      }
      slot.resident_id = dto.resident_id || null;
    }

    if (dto.vehicle_id !== undefined) {
      if (dto.vehicle_id) {
        const vehicle = await this.vehicleRepository.findOneBy({
          id: dto.vehicle_id,
          organization_id: orgId,
        });
        if (!vehicle) {
          throw new NotFoundException(
            'Vehicle not found in active organization',
          );
        }
      }
      slot.vehicle_id = dto.vehicle_id || null;
    }

    if (dto.slot_number !== undefined) {
      slot.slot_number = dto.slot_number.toUpperCase().trim();
    }
    if (dto.zone !== undefined) {
      slot.zone = dto.zone;
    }
    if (dto.slot_type !== undefined) {
      slot.slot_type = dto.slot_type;
    }
    if (dto.status !== undefined) {
      slot.status = dto.status;
    } else if (dto.flat_id || dto.resident_id || dto.vehicle_id) {
      if (slot.status === 'AVAILABLE') {
        slot.status = 'OCCUPIED';
      }
    }

    // Do not overwrite a guard allocation/release that happened while this
    // admin edit was being validated. Never write the visitor plate here.
    const result = await this.parkingRepository.update({
      id, organization_id: orgId,
      visitor_vehicle_plate: slot.visitor_vehicle_plate || IsNull(),
    }, {
      flat_id: slot.flat_id, resident_id: slot.resident_id, vehicle_id: slot.vehicle_id,
      slot_number: slot.slot_number, zone: slot.zone, slot_type: slot.slot_type,
      status: slot.status, updatedAt: new Date(),
    });
    if (result.affected !== 1) throw new ConflictException('Parking occupancy changed; refresh and try again');
    return this.findOne(id, orgContext);
  }

  async remove(
    id: string,
    orgContext: OrganizationContext,
  ): Promise<ParkingSlot> {
    const slot = await this.findOne(id, orgContext);
    const result = await this.parkingRepository.delete({
      id: slot.id, organization_id: slot.organization_id, visitor_vehicle_plate: IsNull(),
    });
    if (result.affected !== 1) throw new ConflictException('Release the visitor vehicle before removing this bay');
    return slot;
  }
}
