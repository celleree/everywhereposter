import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { OAuthRepository } from '@gitroom/nestjs-libraries/database/prisma/oauth/oauth.repository';
import { CreateOAuthAppDto } from '@gitroom/nestjs-libraries/dtos/oauth/create-oauth-app.dto';
import { UpdateOAuthAppDto } from '@gitroom/nestjs-libraries/dtos/oauth/update-oauth-app.dto';
import { createHash, randomBytes, randomUUID } from 'crypto';
import { AuthorizeOAuthQueryDto } from '@gitroom/nestjs-libraries/dtos/oauth/authorize-oauth.dto';
import { TokenExchangeDto } from '@gitroom/nestjs-libraries/dtos/oauth/token-exchange.dto';
import { RevokeTokenDto } from '@gitroom/nestjs-libraries/dtos/oauth/revoke-token.dto';

import { AuthService } from '@gitroom/helpers/auth/auth.service';

export const ACCOUNTS_READ_SCOPE = 'accounts:read';
export const POSTS_WRITE_SCOPE = 'posts:write';
export const OAUTH_SCOPES = [ACCOUNTS_READ_SCOPE, POSTS_WRITE_SCOPE];
export const parseOAuthScopes = (scope: unknown): string[] => {
  if (typeof scope !== 'string') return [];
  const scopes = scope.split(' ');
  return scopes.length > 0 && scopes.every((s) => OAUTH_SCOPES.includes(s)) &&
    new Set(scopes).size === scopes.length ? scopes : [];
};
export const getOAuthIssuer = () =>
  process.env.NEXT_PUBLIC_BACKEND_URL!.replace(/\/$/, '');
export const getMcpResource = () => `${getOAuthIssuer()}/mcp-oauth`;
export const CLAUDE_CALLBACK_PORT = 48167;
export const CLAUDE_REDIRECT_URI = `http://localhost:${CLAUDE_CALLBACK_PORT}/callback`;
export const isClaudeOAuthClient = (clientId?: string) => clientId?.startsWith('pcc_') === true;
const claudeClientId = (orgId: string) =>
  'pcc_' + createHash('sha256').update(orgId).digest('base64url');

const TOKEN_LIFETIME_SECONDS = 3600;
const REFRESH_LIFETIME_SECONDS = 30 * 24 * 60 * 60;
const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');

@Injectable()
export class OAuthService {
  constructor(private _oauthRepository: OAuthRepository) {}

  async getApp(orgId: string) {
    const app = await this._oauthRepository.getAppByOrgId(orgId);
    if (!app) return false;
    const { clientSecret, ...rest } = app;
    return rest;
  }

  async createApp(orgId: string, dto: CreateOAuthAppDto) {
    const existing = await this._oauthRepository.getAppByOrgId(orgId);
    if (existing) {
      throw new HttpException(
        'You can only have one OAuth application per organization',
        HttpStatus.BAD_REQUEST
      );
    }

    const clientId = 'pca_' + randomBytes(32).toString('base64url');
    const clientSecret = 'pcs_' + randomBytes(48).toString('base64url');
    const encryptedSecret = AuthService.fixedEncryption(clientSecret);

    const app = await this._oauthRepository.createApp(orgId, {
      name: dto.name,
      description: dto.description,
      pictureId: dto.pictureId,
      redirectUrl: dto.redirectUrl,
      clientId,
      clientSecret: encryptedSecret,
    });

    return { ...app, clientSecret };
  }

  async getClaudeApp(orgId: string) {
    const app = await this._oauthRepository.getAppByClientId(claudeClientId(orgId));
    return app?.organizationId === orgId
      ? { clientId: app.clientId, callbackPort: CLAUDE_CALLBACK_PORT } : null;
  }

  async createClaudeCredential(orgId: string, replace: boolean) {
    const clientId = claudeClientId(orgId);
    const clientSecret = 'pcs_' + randomBytes(48).toString('base64url');
    const encrypted = AuthService.fixedEncryption(clientSecret);
    if (replace) {
      if (!await this._oauthRepository.replaceClaudeCredential(orgId, clientId, encrypted)) {
        throw new HttpException('Claude Code is not configured', HttpStatus.NOT_FOUND);
      }
    } else {
      try {
        await this._oauthRepository.createApp(orgId, {
          name: 'Claude Code', redirectUrl: CLAUDE_REDIRECT_URI, clientId, clientSecret: encrypted,
        });
      } catch (error) {
        if ((error as { code?: string }).code === 'P2002') {
          throw new HttpException('Claude Code is already configured', HttpStatus.CONFLICT);
        }
        throw error;
      }
    }
    return { clientId, clientSecret, callbackPort: CLAUDE_CALLBACK_PORT };
  }

  async updateApp(orgId: string, dto: UpdateOAuthAppDto) {
    return this._oauthRepository.updateApp(orgId, {
      ...(dto.name && { name: dto.name }),
      ...(dto.description !== undefined && { description: dto.description }),
      ...(dto.pictureId !== undefined && { pictureId: dto.pictureId }),
      ...(dto.redirectUrl && { redirectUrl: dto.redirectUrl }),
    });
  }

  async deleteApp(orgId: string) {
    const app = await this._oauthRepository.getAppByOrgId(orgId);
    if (!app) {
      throw new HttpException('No OAuth app found', HttpStatus.NOT_FOUND);
    }
    await this._oauthRepository.revokeAllForApp(app.id);
    await this._oauthRepository.deleteApp(orgId);
    return { success: true };
  }

  async rotateSecret(orgId: string) {
    const app = await this._oauthRepository.getAppByOrgId(orgId);
    if (!app) {
      throw new HttpException('No OAuth app found', HttpStatus.NOT_FOUND);
    }

    const newSecret = 'pcs_' + randomBytes(48).toString('base64url');
    const encrypted = AuthService.fixedEncryption(newSecret);
    await this._oauthRepository.updateClientSecret(orgId, encrypted);
    return { clientSecret: newSecret };
  }

  async validateAuthorizationRequest(request: AuthorizeOAuthQueryDto) {
    const app = await this._oauthRepository.getAppByClientId(request.client_id);
    if (!app) {
      throw new HttpException('Invalid client_id', HttpStatus.BAD_REQUEST);
    }
    if (
      (isClaudeOAuthClient(app.clientId) && app.redirectUrl !== CLAUDE_REDIRECT_URI) ||
      request.response_type !== 'code' ||
      request.redirect_uri !== app.redirectUrl ||
      !parseOAuthScopes(request.scope).length ||
      request.resource !== getMcpResource() ||
      request.code_challenge_method !== 'S256' ||
      !/^[A-Za-z0-9_-]{43}$/.test(request.code_challenge || '')
    ) {
      throw new HttpException(
        { error: 'invalid_request' },
        HttpStatus.BAD_REQUEST
      );
    }
    return app;
  }

  async createAuthorizationCode(
    oauthAppId: string,
    userId: string,
    organizationId: string,
    request: AuthorizeOAuthQueryDto
  ) {
    if (isClaudeOAuthClient(request.client_id) && claudeClientId(organizationId) !== request.client_id) {
      throw new HttpException('Switch to the workspace that created this Claude Code connection', HttpStatus.FORBIDDEN);
    }
    const code = randomBytes(32).toString('base64url');
    const encryptedCode = AuthService.fixedEncryption(code);
    const codeExpiresAt = new Date(Date.now() + 10 * 60 * 1000);

    await this._oauthRepository.createAuthorization({
      oauthAppId,
      userId,
      organizationId,
      authorizationCode: encryptedCode,
      codeExpiresAt,
      scope: request.scope,
      resource: request.resource,
      redirectUri: request.redirect_uri,
      codeChallenge: request.code_challenge,
    });

    return code;
  }

  async exchangeCodeForToken(request: TokenExchangeDto) {
    const app = await this._oauthRepository.getAppByClientId(request.client_id);
    if (
      !app ||
      app.clientSecret !== AuthService.fixedEncryption(request.client_secret)
    ) {
      throw new HttpException(
        { error: 'invalid_client' },
        HttpStatus.UNAUTHORIZED
      );
    }

    const encryptedCode = AuthService.fixedEncryption(request.code);
    const auth = await this._oauthRepository.findByCode(encryptedCode);
    if (
      !auth ||
      auth.oauthAppId !== app.id ||
      auth.revokedAt ||
      !auth.codeExpiresAt ||
      auth.codeExpiresAt <= new Date() ||
      !parseOAuthScopes(auth.scope).length ||
      auth.resource !== getMcpResource() ||
      request.resource !== auth.resource ||
      request.redirect_uri !== auth.redirectUri ||
      !/^[A-Za-z0-9._~-]{43,128}$/.test(request.code_verifier || '') ||
      createHash('sha256').update(request.code_verifier).digest('base64url') !==
        auth.codeChallenge
    ) {
      throw new HttpException(
        { error: 'invalid_grant' },
        HttpStatus.BAD_REQUEST
      );
    }

    const token = 'pos_' + randomBytes(32).toString('base64url');
    const refreshToken = 'por_' + randomBytes(32).toString('base64url');
    const redeemed = await this._oauthRepository.exchangeCodeForToken(
      auth,
      encryptedCode,
      AuthService.fixedEncryption(token),
      new Date(Date.now() + TOKEN_LIFETIME_SECONDS * 1000),
      { tokenHash: tokenHash(refreshToken), familyId: randomUUID(),
        expiresAt: new Date(Date.now() + REFRESH_LIFETIME_SECONDS * 1000) },
      app.clientSecret
    );
    if (redeemed.count !== 1) {
      throw new HttpException(
        { error: 'invalid_grant' },
        HttpStatus.BAD_REQUEST
      );
    }
    return {
      access_token: token,
      refresh_token: refreshToken,
      token_type: 'bearer',
      expires_in: TOKEN_LIFETIME_SECONDS,
      scope: auth.scope,
    };
  }

  async refreshToken(request: TokenExchangeDto) {
    const app = await this._oauthRepository.getAppByClientId(request.client_id);
    if (!app || app.clientSecret !== AuthService.fixedEncryption(request.client_secret)) {
      throw new HttpException({ error: 'invalid_client' }, HttpStatus.UNAUTHORIZED);
    }
    const invalidGrant = () => new HttpException({ error: 'invalid_grant' }, HttpStatus.BAD_REQUEST);
    if (!/^por_[A-Za-z0-9_-]{43}$/.test(request.refresh_token || '')) throw invalidGrant();
    const refresh = await this._oauthRepository.findByRefreshToken(tokenHash(request.refresh_token!));
    const auth = refresh?.authorization;
    if (!auth || auth.oauthAppId !== app.id || auth.revokedAt ||
        auth.refreshFamilyId !== refresh.familyId || refresh.expiresAt <= new Date() ||
        auth.resource !== getMcpResource() || !parseOAuthScopes(auth.scope).length ||
        (request.resource !== undefined && request.resource !== auth.resource)) throw invalidGrant();
    const scope = request.scope === undefined ? auth.scope! : request.scope;
    if (!parseOAuthScopes(scope).length ||
        parseOAuthScopes(scope).some((s) => !parseOAuthScopes(auth.scope).includes(s))) {
      throw new HttpException({ error: 'invalid_scope' }, HttpStatus.BAD_REQUEST);
    }
    const accessToken = 'pos_' + randomBytes(32).toString('base64url');
    const refreshToken = 'por_' + randomBytes(32).toString('base64url');
    const rotated = await this._oauthRepository.rotateRefreshToken(refresh, {
      tokenHash: tokenHash(refreshToken), accessToken: AuthService.fixedEncryption(accessToken),
      tokenExpiresAt: new Date(Date.now() + TOKEN_LIFETIME_SECONDS * 1000), scope,
    }, app.clientSecret);
    if (!rotated) throw invalidGrant();
    return { access_token: accessToken, refresh_token: refreshToken,
      token_type: 'bearer', expires_in: TOKEN_LIFETIME_SECONDS, scope };
  }

  async getOrgByOAuthToken(token: string, resource: string, scope?: string) {
    if (
      !token.startsWith('pos_') ||
      resource !== getMcpResource() ||
      (scope !== undefined && !OAUTH_SCOPES.includes(scope))
    )
      return null;
    const auth = await this._oauthRepository.findByAccessToken(
      AuthService.fixedEncryption(token)
    );
    if (
      !auth ||
      auth.revokedAt ||
      auth.oauthApp.deletedAt ||
      !auth.tokenExpiresAt ||
      auth.tokenExpiresAt <= new Date() ||
      auth.resource !== resource ||
      !parseOAuthScopes(auth.scope).length ||
      (scope !== undefined && !parseOAuthScopes(auth.scope).includes(scope)) ||
      !auth.user.activated ||
      !auth.user.organizations.some(
        (membership) =>
          membership.organizationId === auth.organizationId &&
          !membership.disabled
      )
    )
      return null;
    return auth;
  }

  async getApprovedApps(userId: string) {
    const grants = await this._oauthRepository.getApprovedApps(userId);
    return grants.map(({ organization, oauthApp: { clientId, ...oauthApp }, ...grant }) => {
      if (!isClaudeOAuthClient(clientId)) return { ...grant, oauthApp };
      const workspace = organization.users.length
        ? { name: organization.name, id: organization.id }
        : null;
      return { ...grant, oauthApp, workspace };
    });
  }

  async revokeToken(request: RevokeTokenDto) {
    const app = await this._oauthRepository.getAppByClientId(request.client_id);
    if (!app || app.clientSecret !== AuthService.fixedEncryption(request.client_secret)) {
      throw new HttpException({ error: 'invalid_client' }, HttpStatus.UNAUTHORIZED);
    }
    // RFC 7009: unknown tokens and tokens belonging to another client are no-ops.
    await this._oauthRepository.revokeToken(app.id, tokenHash(request.token),
      AuthService.fixedEncryption(request.token));
  }

  async revokeApp(userId: string, authId: string) {
    await this._oauthRepository.revokeAuthorization(userId, authId);
    return { success: true };
  }
}
