import { Body, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ApiHeader, ApiOkResponse, ApiOperation } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import {
  reviewSubmissionSchema,
  ReviewService,
  SubmissionService,
} from '@modules/submissions/submissions.public';
import { ApiKeyContext, CurrentApiKey } from '../http/api-key-context';
import { RequireScopes } from '../http/require-scopes.decorator';
import { ApiScope } from '../scopes';
import { PublicSubmission, toPublicSubmission } from '../services/public-shapes';
import { SUBMISSION_SCHEMA } from './openapi-schemas';
import { OwnedRecords } from './owned.service';
import { PublicApiController } from './public-api-controller.decorator';

class PublicReviewDto extends createZodDto(reviewSubmissionSchema) {}

@PublicApiController('submissions', 'Submissions')
export class PublicSubmissionsController {
  constructor(
    private readonly submissions: SubmissionService,
    private readonly reviews: ReviewService,
    private readonly owned: OwnedRecords,
  ) {}

  @ApiOperation({ summary: 'Get one submission with every revision and review.' })
  @ApiOkResponse({ schema: SUBMISSION_SCHEMA })
  @RequireScopes(ApiScope.SubmissionsRead)
  @Get(':submissionId')
  async get(
    @CurrentApiKey() key: ApiKeyContext,
    @Param('submissionId', ParseUUIDPipe) submissionId: string,
  ): Promise<PublicSubmission> {
    await this.owned.submission(key.organizationId, submissionId);
    return toPublicSubmission(await this.submissions.getById(submissionId, key.actingUserId));
  }

  @ApiOperation({
    summary: 'Approve, reject, or request changes on a pending submission.',
    description:
      'Same rules as reviewing in Zeyoo: approval credits the creator under the campaign terms.',
  })
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  @ApiOkResponse({ schema: SUBMISSION_SCHEMA })
  @RequireScopes(ApiScope.SubmissionsReview)
  @HttpCode(HttpStatus.OK)
  @Post(':submissionId/review')
  async review(
    @CurrentApiKey() key: ApiKeyContext,
    @Param('submissionId', ParseUUIDPipe) submissionId: string,
    @Body() dto: PublicReviewDto,
  ): Promise<PublicSubmission> {
    await this.owned.submission(key.organizationId, submissionId);
    return toPublicSubmission(await this.reviews.review(submissionId, key.actingUserId, dto));
  }
}
