import { IsIn, ValidateIf } from 'class-validator';

import { launchOffers, type LaunchOffer } from '../../database/prisma/subscriptions/pricing';

export class BillingSubscribeDto {
  @IsIn(['MONTHLY', 'YEARLY'])
  period: 'MONTHLY' | 'YEARLY';

  @IsIn(['STANDARD', 'PRO', 'TEAM', 'ULTIMATE', 'LAUNCH_V1'])
  billing: 'STANDARD' | 'PRO' | 'TEAM' | 'ULTIMATE' | 'LAUNCH_V1';

  @ValidateIf((_object, value) => value !== undefined)
  @IsIn(Object.keys(launchOffers))
  launchOffer?: LaunchOffer;

  utm: string;

  dub: string;

  datafast_session_id: string;
  datafast_visitor_id: string;
}
