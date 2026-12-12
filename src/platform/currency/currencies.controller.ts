import { Controller, Get } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Public } from '@platform/auth';
import { CurrencyPolicy } from './currency-policy';

export interface CurrenciesView {
  /** Currencies campaigns, wallets and payouts can use; nothing converts between them. */
  supported: string[];
  /** What new campaigns and top-ups use unless another is picked. */
  default: string;
}

/** Lets the apps offer the currencies Zeyoo works in instead of hard-coding them. */
@ApiTags('currencies')
@Controller('currencies')
export class CurrenciesController {
  constructor(private readonly currencies: CurrencyPolicy) {}

  @Public()
  @Get()
  list(): CurrenciesView {
    return { supported: [...this.currencies.supported], default: this.currencies.default };
  }
}
