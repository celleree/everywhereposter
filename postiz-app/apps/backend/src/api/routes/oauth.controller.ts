import {
  Body,
  Headers,
  Param,
  ParseUUIDPipe,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpException,
  HttpStatus,
  Post,
  Query,
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  UseFilters,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { getOAuthIssuer, OAuthService } from '@gitroom/nestjs-libraries/database/prisma/oauth/oauth.service';
import { GetUserFromRequest } from '@gitroom/nestjs-libraries/user/user.from.request';
import { GetOrgFromRequest } from '@gitroom/nestjs-libraries/user/org.from.request';
import { User, Organization } from '@prisma/client';
import { AuthorizeOAuthQueryDto, ApproveOAuthDto } from '@gitroom/nestjs-libraries/dtos/oauth/authorize-oauth.dto';
import { TokenExchangeDto } from '@gitroom/nestjs-libraries/dtos/oauth/token-exchange.dto';
import { approveClaudeReview, readClaudeReview } from '@gitroom/nestjs-libraries/chat/claude-post-review';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import { RevokeTokenDto } from '@gitroom/nestjs-libraries/dtos/oauth/revoke-token.dto';

@Catch(HttpException)
class OAuthTokenExceptionFilter implements ExceptionFilter {
  catch(exception: HttpException, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse();
    const body = exception.getResponse();
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Pragma', 'no-cache');
    response.status(exception.getStatus()).json(
      typeof body === 'object' && 'error' in body && typeof body.error === 'string' &&
        ['invalid_client', 'invalid_grant', 'invalid_scope', 'unsupported_grant_type'].includes(body.error)
        ? { error: body.error } : { error: 'invalid_request' }
    );
  }
}

@ApiTags('OAuth')
@Controller('/oauth')
export class OAuthController {
  constructor(private _oauthService: OAuthService) {}

  @Post('/revoke')
  @UseFilters(OAuthTokenExceptionFilter)
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async revoke(@Body() body: RevokeTokenDto) {
    await this._oauthService.revokeToken(body);
  }

  @Get('/authorize')
  async authorize(@Query() query: AuthorizeOAuthQueryDto) {
    const app = await this._oauthService.validateAuthorizationRequest(
      query
    );

    return {
      app: {
        name: app.name,
        description: app.description,
        picture: app.picture,
        clientId: app.clientId,
        redirectUrl: app.redirectUrl,
      },
      state: query.state,
    };
  }

  @Post('/token')
  @UseFilters(OAuthTokenExceptionFilter)
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @Header('Pragma', 'no-cache')
  async token(@Body() body: TokenExchangeDto) {
    if (body.grant_type === 'refresh_token') {
      return this._oauthService.refreshToken(body);
    }
    if (body.grant_type !== 'authorization_code') {
      throw new HttpException(
        { error: 'unsupported_grant_type' },
        HttpStatus.BAD_REQUEST
      );
    }

    return this._oauthService.exchangeCodeForToken(
      body
    );
  }
}

@ApiTags('OAuth')
@Controller('/oauth')
export class OAuthAuthorizedController {
  constructor(private _oauthService: OAuthService) {}

  @Get('/claude-review/:id')
  @Header('Cache-Control', 'no-store')
  async readReview(
    @Param('id', ParseUUIDPipe) id: string,
    @GetUserFromRequest() user: User,
    @GetOrgFromRequest() org: Organization
  ) {
    const review = process.env.REDIS_URL && await readClaudeReview(ioRedis, id, user.id, org.id);
    if (!review) throw new HttpException('Preview not found or expired', HttpStatus.NOT_FOUND);
    return { preview: review.preview, destinations: review.destinations };
  }

  @Post('/claude-review/:id')
  @Header('Cache-Control', 'no-store')
  async approveReview(
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('origin') origin: string,
    @GetUserFromRequest() user: User,
    @GetOrgFromRequest() org: Organization
  ) {
    if (!origin || origin !== new URL(process.env.FRONTEND_URL!).origin) {
      throw new HttpException('Approve this batch in EverywherePoster', HttpStatus.FORBIDDEN);
    }
    if (!process.env.REDIS_URL || !await approveClaudeReview(ioRedis, id, user.id, org.id)) {
      throw new HttpException('Preview not found or expired', HttpStatus.NOT_FOUND);
    }
    return { approved: true };
  }

  @Post('/authorize')
  async approveOrDeny(
    @Body() body: ApproveOAuthDto,
    @GetUserFromRequest() user: User,
    @GetOrgFromRequest() org: Organization
  ) {
    const app = await this._oauthService.validateAuthorizationRequest(
      body
    );

    if (body.action === 'deny') {
      const redirectUrl = new URL(app.redirectUrl);
      redirectUrl.searchParams.set('error', 'access_denied');
      redirectUrl.searchParams.set('iss', getOAuthIssuer());
      if (body.state) {
        redirectUrl.searchParams.set('state', body.state);
      }
      return { redirect: redirectUrl.toString() };
    }

    const code = await this._oauthService.createAuthorizationCode(
      app.id,
      user.id,
      org.id,
      body
    );

    const redirectUrl = new URL(app.redirectUrl);
    redirectUrl.searchParams.set('code', code);
    redirectUrl.searchParams.set('iss', getOAuthIssuer());
    if (body.state) {
      redirectUrl.searchParams.set('state', body.state);
    }
    return { redirect: redirectUrl.toString() };
  }
}
