import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { CreateOrgUserDto } from '../../libraries/nestjs-libraries/src/dtos/auth/create.org.user.dto';
import { LoginUserDto } from '../../libraries/nestjs-libraries/src/dtos/auth/login.user.dto';
import { ForgotReturnPasswordDto } from '../../libraries/nestjs-libraries/src/dtos/auth/forgot-return.password.dto';
import {
  resolvePublicAuthAlias,
  signedOutAppRedirectPath,
} from '../../apps/frontend/src/helpers/auth.public.paths';
import {
  REGISTER_DRAFT_KEY,
  clearRegisterDraft,
  loadRegisterDraft,
  saveRegisterDraft,
} from '../../apps/frontend/src/components/auth/register.draft';

describe('public auth path aliases', () => {
  it('sends common sign-in and sign-up guesses to the real auth pages', () => {
    expect(resolvePublicAuthAlias('/login')).toBe('/auth/login');
    expect(resolvePublicAuthAlias('/signup')).toBe('/auth');
    expect(resolvePublicAuthAlias('/auth/register')).toBe('/auth');
    expect(resolvePublicAuthAlias('/auth/signup')).toBe('/auth');
    expect(resolvePublicAuthAlias('/auth/reset')).toBe('/auth/forgot');
    expect(resolvePublicAuthAlias('/create')).toBeNull();
  });

  it('keeps the public root on signup and sends other signed-out app paths to login', () => {
    expect(signedOutAppRedirectPath('/')).toBe('/auth');
    expect(signedOutAppRedirectPath('/create')).toBe('/auth/login');
    expect(signedOutAppRedirectPath('/launches')).toBe('/auth/login');
  });
});

describe('register draft persistence', () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it('restores email and company after a same-tab navigation', () => {
    saveRegisterDraft({ email: 'pat@example.com', company: 'Pat Studio' });
    expect(loadRegisterDraft()).toEqual({
      email: 'pat@example.com',
      company: 'Pat Studio',
    });
    clearRegisterDraft();
    expect(sessionStorage.getItem(REGISTER_DRAFT_KEY)).toBeNull();
    expect(loadRegisterDraft()).toBeNull();
  });
});

describe('auth validation copy and password policy', () => {
  it('requires a valid email and an 8-character signup password', async () => {
    const dto = plainToInstance(CreateOrgUserDto, {
      email: 'not-an-email',
      password: 'short',
      company: 'ab',
      provider: 'LOCAL',
    });
    const errors = await validate(dto);
    const messages = errors.flatMap((error) => Object.values(error.constraints || {}));
    expect(messages).toEqual(
      expect.arrayContaining([
        'Enter a valid email address',
        'Password must be at least 8 characters',
        'Company must be at least 3 characters',
      ])
    );
  });

  it('still lets existing shorter passwords reach login validation', async () => {
    const dto = plainToInstance(LoginUserDto, {
      email: 'pat@example.com',
      password: 'abc',
      provider: 'LOCAL',
    });
    await expect(validate(dto)).resolves.toEqual([]);
  });

  it('requires an 8-character password when resetting', async () => {
    const dto = plainToInstance(ForgotReturnPasswordDto, {
      password: 'short',
      repeatPassword: 'short',
      token: 'reset-token',
    });
    const errors = await validate(dto);
    const messages = errors.flatMap((error) => Object.values(error.constraints || {}));
    expect(messages).toContain('Password must be at least 8 characters');
  });
});
