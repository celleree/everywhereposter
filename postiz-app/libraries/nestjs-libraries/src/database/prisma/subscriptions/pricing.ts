export interface PricingInnerInterface {
  current: string;
  unlimited_channels?: boolean;
  unlimited_posts?: boolean;
  prepaid_ai?: boolean;
  month_price: number;
  year_price: number;
  channel?: number;
  posts_per_month: number;
  team_members: boolean;
  community_features: boolean;
  featured_by_gitroom: boolean;
  ai: boolean;
  import_from_channels: boolean;
  image_generator?: boolean;
  image_generation_count: number;
  generate_videos: number;
  public_api: boolean;
  webhooks: number;
  autoPost: boolean;
}
export interface PricingInterface {
  [key: string]: PricingInnerInterface;
}
export const LAUNCH_PLAN = 'LAUNCH_V1' as const;
export const pricing: PricingInterface = {
  LAUNCH_V1: {
    current: 'LAUNCH_V1', month_price: 9, year_price: 90,
    // Numeric DB fields remain zero; explicit flags, not artificial quotas,
    // represent the approved unlimited ordinary publishing allowance.
    channel: 0, posts_per_month: 0, unlimited_channels: true, unlimited_posts: true,
    prepaid_ai: true, team_members: false, community_features: false,
    featured_by_gitroom: false, ai: false, import_from_channels: false,
    image_generator: false, image_generation_count: 0, generate_videos: 0,
    public_api: false, webhooks: 0, autoPost: false,
  },
  FREE: {
    current: 'FREE',
    month_price: 0,
    year_price: 0,
    channel: 0,
    image_generation_count: 0,
    posts_per_month: 0,
    team_members: false,
    community_features: false,
    featured_by_gitroom: false,
    ai: false,
    import_from_channels: false,
    image_generator: false,
    public_api: false,
    webhooks: 0,
    autoPost: false,
    generate_videos: 0,
  },
  STANDARD: {
    current: 'STANDARD',
    month_price: 29,
    year_price: 278,
    channel: 5,
    posts_per_month: 400,
    image_generation_count: 20,
    team_members: false,
    ai: true,
    community_features: false,
    featured_by_gitroom: false,
    import_from_channels: true,
    image_generator: false,
    public_api: true,
    webhooks: 2,
    autoPost: false,
    generate_videos: 3,
  },
  TEAM: {
    current: 'TEAM',
    month_price: 39,
    year_price: 374,
    channel: 10,
    posts_per_month: 1000000,
    image_generation_count: 100,
    community_features: true,
    team_members: true,
    featured_by_gitroom: true,
    ai: true,
    import_from_channels: true,
    image_generator: true,
    public_api: true,
    webhooks: 10,
    autoPost: true,
    generate_videos: 10,
  },
  PRO: {
    current: 'PRO',
    month_price: 49,
    year_price: 470,
    channel: 30,
    posts_per_month: 1000000,
    image_generation_count: 300,
    community_features: true,
    team_members: true,
    featured_by_gitroom: true,
    ai: true,
    import_from_channels: true,
    image_generator: true,
    public_api: true,
    webhooks: 30,
    autoPost: true,
    generate_videos: 30,
  },
  ULTIMATE: {
    current: 'ULTIMATE',
    month_price: 99,
    year_price: 950,
    channel: 100,
    posts_per_month: 1000000,
    image_generation_count: 500,
    community_features: true,
    team_members: true,
    featured_by_gitroom: true,
    ai: true,
    import_from_channels: true,
    image_generator: true,
    public_api: true,
    webhooks: 10000,
    autoPost: true,
    generate_videos: 60,
  },
};

// Launch subscriptions share prepaid-AI and publishing permissions. A stored
// allowance of zero belongs to the original unlimited offer; paid channel
// bundles have fixed positive allowances established by their Stripe price.
export const launchOffers = {
  LAUNCH_STANDARD: { label: 'Standard', monthly: 27, channels: 5 },
  LAUNCH_TEAM: { label: 'Team', monthly: 37, channels: 10 },
  LAUNCH_PRO: { label: 'Pro', monthly: 46, channels: 30 },
  LAUNCH_ULTIMATE: { label: 'Ultimate', monthly: 94, channels: 100 },
} as const;
export type LaunchOffer = keyof typeof launchOffers;
export function isLaunchOffer(key: string | undefined): key is LaunchOffer {
  return typeof key === 'string' && Object.prototype.hasOwnProperty.call(launchOffers, key);
}

export function launchOfferForChannels(channels: number | undefined) {
  return (Object.keys(launchOffers) as LaunchOffer[]).find(key => launchOffers[key].channels === channels);
}

export function billingSelection(key: string) {
  return isLaunchOffer(key) ? { billing: LAUNCH_PLAN, launchOffer: key } : { billing: key };
}

export function planDetails(key: string): PricingInnerInterface {
  if (!isLaunchOffer(key)) return pricing[key];
  const { monthly, channels } = launchOffers[key];
  return { ...pricing.LAUNCH_V1, month_price: monthly, year_price: monthly * 10, channel: channels, unlimited_channels: false };
}

export function channelAllowance(subscription?: { subscriptionTier?: string; totalChannels?: number } | null): number {
  if (subscription?.subscriptionTier === LAUNCH_PLAN && subscription.totalChannels === 0) return Infinity;
  return subscription?.totalChannels ?? 0;
}

export function purchasePlans(currentTier?: string, channels?: number): [string, PricingInnerInterface][] {
  if (currentTier === LAUNCH_PLAN) {
    const key = launchOfferForChannels(channels);
    if (key) return [[key, planDetails(key)]];
    return channels === 0 ? [[LAUNCH_PLAN, pricing.LAUNCH_V1]] : [];
  }
  if (currentTier && currentTier !== 'FREE') {
    return Object.entries(pricing).filter(([key]) => key !== 'FREE' && key !== LAUNCH_PLAN);
  }
  return Object.keys(launchOffers).map(key => [key, planDetails(key)]);
}
