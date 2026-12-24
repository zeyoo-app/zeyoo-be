import { HttpException, HttpStatus } from '@nestjs/common';

/** An error the apps tell apart by `code`. */
export class NearbyException extends HttpException {
  constructor(status: HttpStatus, code: string, message: string) {
    super({ statusCode: status, code, message }, status);
  }
}
