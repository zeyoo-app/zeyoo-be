import { Body, Controller, Get, HttpCode, HttpStatus, Post, Query, Res } from '@nestjs/common';
import { ApiExcludeEndpoint, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { Public } from '@platform/auth';
import { SignInResult } from '../services/auth.service';
import { SsoDiscovery, SsoLoginService } from './sso-login.service';
import { SsoDiscoverDto, SsoExchangeDto, SsoStartDto } from './sso.dto';

@ApiTags('auth')
@Controller('auth/sso')
export class SsoAuthController {
  constructor(private readonly sso: SsoLoginService) {}

  // Home-realm discovery: does this work email's domain sign in through SSO?
  // Answers about the domain only, never whether an account exists.
  @Public()
  @HttpCode(HttpStatus.OK)
  @Post('discover')
  discover(@Body() dto: SsoDiscoverDto): Promise<SsoDiscovery> {
    return this.sso.discover(dto.email);
  }

  // Starts SSO: returns the address to open in a browser (system browser on mobile).
  @Public()
  @HttpCode(HttpStatus.OK)
  @Post('start')
  start(@Body() dto: SsoStartDto): Promise<{ authorizeUrl: string }> {
    return this.sso.start(dto);
  }

  // Polis sends the browser here after the identity provider; we redirect on to the
  // client with a single-use code (or an error code).
  @Public()
  @ApiExcludeEndpoint()
  @Get('callback')
  async callback(
    @Query('code') code: string | undefined,
    @Query('state') state: string | undefined,
    @Query('error') error: string | undefined,
    @Res() response: Response,
  ): Promise<void> {
    const target = await this.sso.callback({ code, state, error });
    response.redirect(HttpStatus.FOUND, target);
  }

  // Trades the single-use code plus the PKCE verifier for session tokens.
  @Public()
  @HttpCode(HttpStatus.OK)
  @Post('exchange')
  exchange(@Body() dto: SsoExchangeDto): Promise<SignInResult> {
    return this.sso.exchange(dto);
  }
}
