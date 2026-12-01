import { IsIn, IsString, MaxLength, Matches, ValidateIf } from 'class-validator';

import { launchOffers, type LaunchOffer } from '../../database/prisma/subscriptions/pricing';

export class BillingSubscribeDto {
  @IsIn(['MONTHLY', 'YEARLY'])
  period: 'MONTHLY' | 'YEARLY';

  @IsIn(['STANDARD', 'PRO', 'TEAM', 'ULTIMATE', 'LAUNCH_V1'])
  billing: 'STANDARD' | 'PRO' | 'TEAM' | 'ULTIMATE' | 'LAUNCH_V1';

  @ValidateIf((_object, value) => value !== undefined)
  @IsIn(Object.keys(launchOffers))
  launchOffer?: LaunchOffer;

  @ValidateIf((_object, value) => value !== undefined && value !== '')
  @IsString()
  @MaxLength(64)
  @Matches(/^\s*PLANQUIZ15\s*$/i)
  promoCode?: string;

  utm: string;

  dub: string;

  datafast_session_id: string;
  datafast_visitor_id: string;
}
