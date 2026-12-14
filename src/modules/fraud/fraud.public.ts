// Public surface of the fraud module. Other modules import ONLY from here.
export { FraudModule } from './fraud.module';
export { FraudService } from './services/fraud.service';
export type { FraudCaseView } from './services/fraud.service';
export {
  assessEngagement,
  riskLevelForScore,
  scoreViewRisk,
  VIEW_RISK_RULES,
} from './domain/risk-rules';
export type { ViewRisk, ViewRiskSignal } from './domain/risk-rules';
export { RiskMonitorService, higherRisk } from './services/risk-monitor.service';
export type { CampaignRiskAlert, CreatorCampaignRisk } from './services/risk-monitor.service';
