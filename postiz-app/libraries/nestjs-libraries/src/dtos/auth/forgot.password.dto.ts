import { IsDefined, IsEmail, IsString } from 'class-validator';

export class ForgotPasswordDto {
  @IsString()
  @IsDefined()
  @IsEmail({}, { message: 'Enter a valid email address' })
  email: string;
}
