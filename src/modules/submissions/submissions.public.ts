// Public surface of the submissions module. Other modules import ONLY from here.
export { SubmissionsModule } from './submissions.module';
export { ReviewService } from './services/review.service';
export { SubmissionService } from './services/submission.service';
export type {
  CommunitySubmission,
  SubmissionDetail,
  SubmissionForReview,
  SubmissionLink,
  SubmittedListener,
} from './services/submission.service';
export { reviewSubmissionSchema } from './dto/review-submission.dto';
export type { ClipSubmissionGate, PerkSubmissionGate } from './services/submission.service';
export type { SubmitContentDto } from './dto/submit-content.dto';
export type { ReviewedListener } from './services/review.service';
