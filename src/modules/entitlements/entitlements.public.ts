// Public surface of the entitlements module. Other modules import ONLY from here.
export { EntitlementsModule } from './entitlements.module';
export { EntitlementsService } from './services/entitlements.service';
export type { PlanEntitlements } from './services/entitlements.service';
export { PlatformSettingsService } from './services/platform-settings.service';
export type { RiskLevelKey } from './services/platform-settings.service';
export { PLAN_CATALOG, PERKS_PLAN_KEY, CASH_FEE_BPS, planDefinition } from './domain/plan-catalog';
export type { PlanDefinition, PlanKey } from './domain/plan-catalog';
