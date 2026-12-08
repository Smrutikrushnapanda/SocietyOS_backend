import {
  Controller,
  Post,
  Get,
  Body,
  Headers,
  HttpCode,
  HttpStatus,
  UseGuards,
  Request,
  Res,
  UnauthorizedException,
  BadRequestException,
} from '@nestjs/common';
import type { Response } from 'express';
import { assertSessionOrigin, deliverSession, sessionCredential, clearSessionCookie, sessionPortal } from '../session-cookie';
import { ApiTags } from '@nestjs/swagger';
import { AuthService } from '../auth.service';
import { AuthGuard, AllowPlatformAccess } from '../guards/auth.guard';

import {
  OTPIsRequestDto,
  OTPIsVerifiedDto,
  RefreshTokenDto,
  LogoutDto,
  PasswordLoginDto,
  SuperAdminLoginDto,
  ForgotPasswordDto,
  VerifyRecoveryOtpDto,
  ResetPasswordDto,
  WhatsAppOtpRequestDto,
  WhatsAppOtpVerifyDto,
} from '../dto/auth.dto';

@Controller('auth')
@ApiTags('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Post('login')
  @HttpCode(HttpStatus.OK)
  async loginWithPassword(@Body() body: PasswordLoginDto, @Request() req?: any, @Res({ passthrough: true }) res?: Response) {
    const mobileNumber = body?.mobileNumber;
    const password = body?.password;
    if (!mobileNumber || !password) {
      throw new BadRequestException('Mobile number and password are required');
    }
    assertSessionOrigin(req);
    const portal = sessionPortal(req);
    if (body.organizationId && portal !== 'admin') throw new BadRequestException('Organization sign-in requires the society admin portal');
    return deliverSession(req, res, await this.authService.loginWithPassword(mobileNumber, password, portal, body.organizationId));
  }

  @Post('super-admin/login')
  @HttpCode(HttpStatus.OK)
  async loginSuperAdmin(@Body() body: SuperAdminLoginDto, @Request() req?: any, @Res({ passthrough: true }) res?: Response) {
    assertSessionOrigin(req);
    if (sessionPortal(req) !== 'super-admin') throw new UnauthorizedException('Platform portal required');
    return deliverSession(req, res, await this.authService.loginSuperAdmin(body.username, body.password));
  }

  @Post('request-otp')
  @HttpCode(HttpStatus.OK)
  async requestOTP(
    @Body() body: OTPIsRequestDto,
    @Headers('x-portal-role') portalRole?: string,
  ) {
    const mobileNumber = body?.mobileNumber;
    if (!mobileNumber) {
      throw new BadRequestException('Mobile number is required');
    }
    return this.authService.requestOTP(mobileNumber, 'whatsapp', portalRole, true);
  }

  @Post('verify-otp')
  @HttpCode(HttpStatus.OK)
  async verifyOTP(@Body() body: OTPIsVerifiedDto, @Request() req?: any, @Res({ passthrough: true }) res?: Response) {
    const mobileNumber = body?.mobileNumber;
    const otp = body?.otp;
    if (!mobileNumber || !otp) {
      return {
        success: false,
        message: 'Mobile number and OTP are required',
      };
    }
    assertSessionOrigin(req);
    return deliverSession(req, res, await this.authService.verifyOTP(mobileNumber, otp, sessionPortal(req)));
  }

  @Post('whatsapp/request-otp')
  @HttpCode(HttpStatus.OK)
  async requestWhatsAppOTP(
    @Body() body: WhatsAppOtpRequestDto,
    @Headers('x-portal-role') portalRole?: string,
  ) {
    const mobileNumber = body?.mobileNumber;
    if (!mobileNumber) {
      throw new BadRequestException('Mobile number is required');
    }
    return this.authService.requestOTP(mobileNumber, 'whatsapp', portalRole, true);
  }

  @Post('whatsapp/verify-otp')
  @HttpCode(HttpStatus.OK)
  async verifyWhatsAppOTP(@Body() body: WhatsAppOtpVerifyDto, @Request() req?: any, @Res({ passthrough: true }) res?: Response) {
    const mobileNumber = body?.mobileNumber;
    const otp = body?.otp;
    if (!mobileNumber || !otp) {
      throw new BadRequestException('Mobile number and OTP are required');
    }
    assertSessionOrigin(req);
    return deliverSession(req, res, await this.authService.verifyOTP(mobileNumber, otp, sessionPortal(req)));
  }

  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  async forgotPassword(@Body() body: ForgotPasswordDto) {
    const mobileNumber = body?.mobileNumber;
    if (!mobileNumber) {
      throw new BadRequestException('Mobile number is required');
    }
    return this.authService.forgotPassword(mobileNumber);
  }

  @Post('verify-recovery-otp')
  @HttpCode(HttpStatus.OK)
  async verifyRecoveryOTP(@Body() body: VerifyRecoveryOtpDto) {
    const mobileNumber = body?.mobileNumber;
    const otp = body?.otp;
    if (!mobileNumber || !otp) {
      throw new BadRequestException('Mobile number and OTP are required');
    }
    return this.authService.verifyRecoveryOTP(mobileNumber, otp);
  }

  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  async resetPassword(@Body() body: ResetPasswordDto) {
    const recoveryToken = body?.recoveryToken;
    const newPassword = body?.newPassword;
    if (!recoveryToken || !newPassword) {
      throw new BadRequestException(
        'Recovery token and new password are required',
      );
    }
    return this.authService.resetPassword(recoveryToken, newPassword);
  }

  @Post('refresh-token')
  @HttpCode(HttpStatus.OK)
  async refreshToken(@Body() body: RefreshTokenDto, @Request() req?: any, @Res({ passthrough: true }) res?: Response) {
    const token = sessionCredential(req, body?.refreshToken);
    if (!token) throw new UnauthorizedException('Refresh session required');
    return deliverSession(req, res, await this.authService.refreshToken(token, body?.rotationId, sessionPortal(req)));
  }

  @Post('logout')
  @HttpCode(HttpStatus.OK)
  async logout(@Body() body: LogoutDto, @Request() req?: any, @Res({ passthrough: true }) res?: Response) {
    const token = sessionCredential(req, body?.refreshToken);
    await this.authService.logout(token);
    clearSessionCookie(req, res);
    return { success: true };
  }

  @Post('activity')
  @AllowPlatformAccess()
  @UseGuards(AuthGuard)
  @HttpCode(HttpStatus.OK)
  async activity(@Request() req: any) {
    assertSessionOrigin(req);
    // Refresh renews cookie expiry. Echoing an activity request's cookie can
    // overwrite a newer rotated token when responses arrive out of order.
    return this.authService.recordActivity(req.user.sessionId, req.user.id, sessionPortal(req));
  }

  @Get('me')
  @AllowPlatformAccess()
  @UseGuards(AuthGuard)
  @HttpCode(HttpStatus.OK)
  async getMe(@Request() req: any) {
    const userId = req.user?.id;
    if (!userId) {
      throw new UnauthorizedException('Unauthenticated');
    }
    return this.authService.getAuthContext(userId, req.headers?.['x-organization-id']);
  }
}
