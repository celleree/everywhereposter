import { Body, ConflictException, Controller, Delete, ForbiddenException, Get, Header, Post, Put, Query } from '@nestjs/common';
import { GetOrgFromRequest } from '@gitroom/nestjs-libraries/user/org.from.request';
import { Organization } from '@prisma/client';
import { ApiTags } from '@nestjs/swagger';
import { OAuthService } from '@gitroom/nestjs-libraries/database/prisma/oauth/oauth.service';
import { CheckPolicies } from '@gitroom/backend/services/auth/permissions/permissions.ability';
import {
  AuthorizationActions,
  Sections,
} from '@gitroom/backend/services/auth/permissions/permission.exception.class';
import { CreateOAuthAppDto } from '@gitroom/nestjs-libraries/dtos/oauth/create-oauth-app.dto';
import { UpdateOAuthAppDto } from '@gitroom/nestjs-libraries/dtos/oauth/update-oauth-app.dto';

@ApiTags('OAuth App')
@Controller('/user/oauth-app')
export class OAuthAppController {
  constructor(private _oauthService: OAuthService) {}

  // The general policy check can allow all actions when billing is disabled.
  private assertClaudeAdmin(
    org: Organization & { users?: { role: string; disabled: boolean }[] },
    workspaceId: string | undefined,
    client = 'Claude Code'
  ) {
    const membership = org.users?.[0];
    if (!membership || membership.disabled || !['ADMIN', 'SUPERADMIN'].includes(membership.role)) {
      throw new ForbiddenException('Workspace administrator required');
    }
    if (!workspaceId || workspaceId !== org.id) {
      throw new ConflictException(`Workspace changed. Refresh before managing ${client} credentials.`);
    }
  }

  @Get('/claude-code')
  @CheckPolicies([AuthorizationActions.Create, Sections.ADMIN])
  async getClaudeApp(@GetOrgFromRequest() org: Organization, @Query('workspaceId') workspaceId?: string) {
    this.assertClaudeAdmin(org, workspaceId);
    return (await this._oauthService.getClaudeApp(org.id)) ?? { configured: false };
  }

  @Post('/claude-code')
  @Header('Cache-Control', 'no-store')
  @CheckPolicies([AuthorizationActions.Create, Sections.ADMIN])
  async createClaudeApp(@GetOrgFromRequest() org: Organization, @Query('workspaceId') workspaceId?: string) {
    this.assertClaudeAdmin(org, workspaceId);
    return this._oauthService.createClaudeCredential(org.id, false);
  }

  @Put('/claude-code')
  @Header('Cache-Control', 'no-store')
  @CheckPolicies([AuthorizationActions.Create, Sections.ADMIN])
  async replaceClaudeApp(@GetOrgFromRequest() org: Organization, @Query('workspaceId') workspaceId?: string) {
    this.assertClaudeAdmin(org, workspaceId);
    return this._oauthService.createClaudeCredential(org.id, true);
  }

  @Get('/claude-connector')
  @CheckPolicies([AuthorizationActions.Create, Sections.ADMIN])
  async getClaudeConnectorApp(@GetOrgFromRequest() org: Organization, @Query('workspaceId') workspaceId?: string) {
    this.assertClaudeAdmin(org, workspaceId, 'Claude');
    return (await this._oauthService.getClaudeConnectorApp(org.id)) ?? { configured: false };
  }

  @Post('/claude-connector')
  @Header('Cache-Control', 'no-store')
  @CheckPolicies([AuthorizationActions.Create, Sections.ADMIN])
  async createClaudeConnectorApp(@GetOrgFromRequest() org: Organization, @Query('workspaceId') workspaceId?: string) {
    this.assertClaudeAdmin(org, workspaceId, 'Claude');
    return this._oauthService.createClaudeConnectorCredential(org.id, false);
  }

  @Put('/claude-connector')
  @Header('Cache-Control', 'no-store')
  @CheckPolicies([AuthorizationActions.Create, Sections.ADMIN])
  async replaceClaudeConnectorApp(@GetOrgFromRequest() org: Organization, @Query('workspaceId') workspaceId?: string) {
    this.assertClaudeAdmin(org, workspaceId, 'Claude');
    return this._oauthService.createClaudeConnectorCredential(org.id, true);
  }

  @Get('/grok-bot')
  @CheckPolicies([AuthorizationActions.Create, Sections.ADMIN])
  async getGrokApp(@GetOrgFromRequest() org: Organization, @Query('workspaceId') workspaceId?: string) {
    this.assertClaudeAdmin(org, workspaceId, 'Grok Bot');
    return (await this._oauthService.getGrokApp(org.id)) ?? { configured: false };
  }

  @Post('/grok-bot')
  @Header('Cache-Control', 'no-store')
  @CheckPolicies([AuthorizationActions.Create, Sections.ADMIN])
  async createGrokApp(@GetOrgFromRequest() org: Organization, @Query('workspaceId') workspaceId?: string) {
    this.assertClaudeAdmin(org, workspaceId, 'Grok Bot');
    return this._oauthService.createGrokCredential(org.id, false);
  }

  @Put('/grok-bot')
  @Header('Cache-Control', 'no-store')
  @CheckPolicies([AuthorizationActions.Create, Sections.ADMIN])
  async replaceGrokApp(@GetOrgFromRequest() org: Organization, @Query('workspaceId') workspaceId?: string) {
    this.assertClaudeAdmin(org, workspaceId, 'Grok Bot');
    return this._oauthService.createGrokCredential(org.id, true);
  }

  @Get('/')
  @CheckPolicies([AuthorizationActions.Create, Sections.ADMIN])
  async getApp(@GetOrgFromRequest() org: Organization) {
    return this._oauthService.getApp(org.id);
  }

  @Post('/')
  @CheckPolicies([AuthorizationActions.Create, Sections.ADMIN])
  async createApp(
    @GetOrgFromRequest() org: Organization,
    @Body() body: CreateOAuthAppDto
  ) {
    return this._oauthService.createApp(org.id, body);
  }

  @Put('/')
  @CheckPolicies([AuthorizationActions.Create, Sections.ADMIN])
  async updateApp(
    @GetOrgFromRequest() org: Organization,
    @Body() body: UpdateOAuthAppDto
  ) {
    return this._oauthService.updateApp(org.id, body);
  }

  @Delete('/')
  @CheckPolicies([AuthorizationActions.Create, Sections.ADMIN])
  async deleteApp(@GetOrgFromRequest() org: Organization) {
    return this._oauthService.deleteApp(org.id);
  }

  @Post('/rotate-secret')
  @CheckPolicies([AuthorizationActions.Create, Sections.ADMIN])
  async rotateSecret(@GetOrgFromRequest() org: Organization) {
    return this._oauthService.rotateSecret(org.id);
  }
}
