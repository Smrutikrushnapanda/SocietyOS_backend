import { Body, Controller, Get, Patch, Post, Param, ParseUUIDPipe, Request, Response, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { AllowPlatformAccess, AuthGuard } from '../auth/guards/auth.guard';
import { PermissionGuard } from '../authorization/permission.guard';
import { RequireOrganizationId, RequirePermission } from '../authorization/require-permission.decorator';
import { OrganizationGuard } from './organization.guard';
import { PlatformOnboardingService } from './platform-onboarding.service';
import { ChangeServiceDto, OnboardOrganizationDto, EditOrganizationDto, PlatformPasswordDto } from './dto/onboard-organization.dto';

const upload = () => FileInterceptor('identity', {limits:{fileSize:5*1024*1024,files:1,fields:16,fieldSize:4096}});

@Controller('platform/organizations')
@AllowPlatformAccess()
@UseGuards(AuthGuard, OrganizationGuard, PermissionGuard)
export class PlatformOrganizationController {
  constructor(private readonly onboarding: PlatformOnboardingService) {}
  @Get()
  @RequirePermission('society:read')
  list(@Request() req: any) { return this.onboarding.list(req.orgContext); }
  @Post()
  @RequirePermission('society:manage')
  @UseInterceptors(upload())
  create(@Request() req: any,@Body() body: OnboardOrganizationDto,@UploadedFile() identity: any) {
    return this.onboarding.create(body,identity,req.orgContext);
  }
  @Patch(':id')
  @RequirePermission('society:manage')
  @UseInterceptors(upload())
  edit(@Request() req: any,@Param('id',ParseUUIDPipe) id:string,@Body() body:EditOrganizationDto,@UploadedFile() identity?: any) {
    return this.onboarding.update(id,body,identity,req.orgContext);
  }
  @Get(':id/identity')
  @RequirePermission('society:manage')
  async identity(@Request() req:any,@Param('id',ParseUUIDPipe) id:string,@Response() res:any) {
    const file=await this.onboarding.identity(id,req.orgContext);
    res.setHeader('Cache-Control','no-store, private');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Content-Type',file.type);
    res.setHeader('Content-Disposition',`attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`);
    return res.send(file.buffer);
  }
  @Patch(':id/admins/:userId/password')
  @RequirePermission('admin_user:manage')
  resetPassword(@Request() req:any,@Param('id',ParseUUIDPipe) id:string,@Param('userId',ParseUUIDPipe) userId:string,@Body() dto:PlatformPasswordDto) {
    return this.onboarding.resetPassword(id,userId,dto.password,req.orgContext);
  }
  @Patch(':id/service')
  @RequirePermission('society:manage')
  renew(@Request() req:any,@Param('id',ParseUUIDPipe) id:string,@Body() dto:ChangeServiceDto) {
    return this.onboarding.renew(id,dto,req.orgContext);
  }
}

@Controller('organization-service')
@UseGuards(AuthGuard,OrganizationGuard,PermissionGuard)
export class OrganizationServiceReminderController {
  constructor(private readonly onboarding:PlatformOnboardingService) {}
  @Post('reminder')
  @RequireOrganizationId()
  @RequirePermission('society:read')
  claim(@Request() req:any) { return this.onboarding.claimReminder(req.orgContext); }
}
