import { Body, Controller, Get, Header, Headers, Post, Req, UseGuards } from '@nestjs/common';
import { IsBoolean, IsIn, IsOptional, IsUUID } from 'class-validator';
import { AuthGuard } from '../auth/guards/auth.guard';
import { RequireOrganizationId } from '../authorization/require-permission.decorator';
import { OrganizationGuard } from '../organization/organization.guard';
import type { OrganizationContext } from '../organization/organization-context.service';
import { RadioService } from './radio.service';
import type { NativeRadioCommand } from './radio.service';

class ConnectionDto { @IsUUID() connectionId!: string; }
class StopDto extends ConnectionDto { @IsUUID() leaseId!: string; }
class DirectOpenDto extends ConnectionDto { @IsUUID() targetUserId!: string; }
class DirectCloseDto extends ConnectionDto { @IsUUID() directId!: string; }
type RadioRequest = { orgContext: OrganizationContext; user: { sessionId: string } };

@Controller('radio')
@UseGuards(AuthGuard, OrganizationGuard)
@RequireOrganizationId()
export class RadioController {
  constructor(private readonly radio: RadioService) {}

  @Post('join')
  @Header('Cache-Control', 'no-store')
  join(@Req() request: RadioRequest) {
    return this.radio.join(request.orgContext, request.user.sessionId);
  }

  @Post('native/join')
  @Header('Cache-Control', 'no-store')
  joinNative(@Req() request: RadioRequest) {
    return this.radio.joinNative(request.orgContext, request.user.sessionId);
  }

  @Get('roster')
  @Header('Cache-Control', 'no-store')
  roster(@Req() request: { orgContext: OrganizationContext }) {
    return this.radio.roster(request.orgContext);
  }

  @Get('history')
  @Header('Cache-Control', 'no-store')
  history(@Req() request: RadioRequest) {
    return this.radio.listHistory(request.orgContext);
  }

  @Post('direct/open')
  @Header('Cache-Control', 'no-store')
  openDirect(@Req() request: RadioRequest, @Body() body: DirectOpenDto) {
    return this.radio.openDirect(request.orgContext, request.user.sessionId, body.connectionId, body.targetUserId);
  }

  @Post('direct/state')
  @Header('Cache-Control', 'no-store')
  directState(@Req() request: RadioRequest, @Body() body: ConnectionDto) {
    return this.radio.directState(request.orgContext, request.user.sessionId, body.connectionId);
  }

  @Post('direct/close')
  closeDirect(@Req() request: RadioRequest, @Body() body: DirectCloseDto) {
    return this.radio.closeDirect(request.orgContext, request.user.sessionId, body.connectionId, body.directId);
  }

  @Post('start')
  start(@Req() request: RadioRequest, @Body() body: ConnectionDto) {
    return this.radio.start(request.orgContext, request.user.sessionId, body.connectionId);
  }

  @Post('emergency/start')
  startEmergency(@Req() request: RadioRequest, @Body() body: ConnectionDto) {
    return this.radio.start(request.orgContext, request.user.sessionId, body.connectionId, true);
  }

  @Post('stop')
  stop(@Req() request: RadioRequest, @Body() body: StopDto) {
    return this.radio.stop(request.orgContext, request.user.sessionId, body.connectionId, body.leaseId);
  }

  @Post('leave')
  leave(@Req() request: RadioRequest, @Body() body: ConnectionDto) {
    return this.radio.leave(request.orgContext, request.user.sessionId, body.connectionId);
  }
}

class NativeCommandDto implements NativeRadioCommand {
  @IsIn(['pulse', 'rejoin', 'start', 'stop', 'openDirect', 'closeDirect', 'leave'])
  action!: NativeRadioCommand['action'];
  @IsOptional() @IsUUID() connectionId?: string;
  @IsOptional() @IsUUID() leaseId?: string;
  @IsOptional() @IsUUID() targetUserId?: string;
  @IsOptional() @IsUUID() directId?: string;
  @IsOptional() @IsBoolean() priority?: boolean;
}

// This endpoint accepts only an opaque radio capability, never a normal
// access token. Each request revalidates the original session and membership.
@Controller('radio/native')
export class NativeRadioController {
  constructor(private readonly radio: RadioService) {}
  @Post('control')
  @Header('Cache-Control', 'no-store')
  control(@Headers('x-radio-credential') credential: string | undefined, @Body() body: NativeCommandDto) {
    return this.radio.nativeControl(credential, body);
  }
}