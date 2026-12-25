import type { MasterSettings } from '../../society-settings/settings.model';
import { Entity, PrimaryColumn, Column, OneToMany } from 'typeorm';
import type { FeaturePlan } from '../../organization/feature-plan';
import { UserRole } from './user-role.entity';

@Entity('organizations')
export class Organization {
  @PrimaryColumn('uuid')
  id: string;

  @Column({ length: 255 })
  name: string;

  @Column({ length: 255, nullable: true })
  identifier: string;

  @Column({ type: 'text', nullable: true })
  address: string;

  @Column({ name: 'is_active', default: true })
  isActive: boolean;

  @Column({ name: 'service_start_date', type: 'date', nullable: true })
  serviceStartDate: string | null;

  @Column({ name: 'service_end_date', type: 'date', nullable: true })
  serviceEndDate: string | null;

  @Column({ name: 'service_plan', type: 'varchar', length: 16, nullable: true })
  servicePlan: string | null;

  @Column({ name: 'feature_plan', type: 'varchar', length: 16, default: 'COMPLETE' })
  featurePlan: FeaturePlan;

  @Column({
    name: 'created_at',
    type: 'timestamp',
    default: () => 'CURRENT_TIMESTAMP',
  })
  createdAt: Date;

  @Column({
    name: 'updated_at',
    type: 'timestamp',
    default: () => 'CURRENT_TIMESTAMP',
  })
  updatedAt: Date;

  @Column({ type: 'jsonb', default: () => "'{}'::jsonb", select: false })
  master_settings: Partial<MasterSettings>;

  @OneToMany(() => UserRole, (userRole) => userRole.organization)
  userRoles: UserRole[];
}
