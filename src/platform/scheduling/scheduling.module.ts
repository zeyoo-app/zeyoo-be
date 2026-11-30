import { Global, Module } from '@nestjs/common';
import { IntervalJobs } from './interval-jobs';

@Global()
@Module({
  providers: [IntervalJobs],
  exports: [IntervalJobs],
})
export class SchedulingModule {}
