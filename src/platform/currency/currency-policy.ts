import { BadRequestException } from '@nestjs/common';

/**
 * Which currencies Zeyoo works in (SUPPORTED_CURRENCIES). Every balance is kept per
 * currency and nothing is ever converted: a campaign is funded, earned and paid out in
 * its own currency, so Zeyoo carries no exchange-rate risk. Launch runs on USD only.
 */
export class CurrencyPolicy {
  constructor(readonly supported: readonly string[]) {}

  /** The currency new campaigns, top-ups and wallets use unless another is chosen. */
  get default(): string {
    return this.supported[0];
  }

  isSupported(currencyCode: string): boolean {
    return this.supported.includes(currencyCode);
  }

  /** The given currency, or the default when none is given; rejects any other. */
  resolve(currencyCode: string | undefined): string {
    const code = currencyCode?.toUpperCase() ?? this.default;
    if (!this.isSupported(code)) {
      throw new BadRequestException(
        `Zeyoo works in ${this.supported.join(', ')}; ${code} is not available.`,
      );
    }
    return code;
  }
}
