import { SetMetadata } from '@nestjs/common';

export const FEATURE_PLANS = ['COMPLETE', 'COMMUNITY'] as const;
export type FeaturePlan = typeof FEATURE_PLANS[number];
export const hasSecurityFeatures = (plan?: FeaturePlan | null) => plan !== 'COMMUNITY';
export const SECURITY_FEATURE_KEY = 'requiresSecurityFeature';
export const RequireSecurityFeature = () => SetMetadata(SECURITY_FEATURE_KEY, true);
