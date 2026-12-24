import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Patch,
  Put,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Principal } from '@platform/auth';
import { Permission, RequirePermission } from '@platform/rbac';
import { City } from '../domain/cities';
import {
  AreaSearchDto,
  NearbyQueryDto,
  SetLocationDto,
  UpdateLocationSettingsDto,
} from '../dto/nearby.dto';
import { AreaResults, AreaSearchService } from '../services/area-search.service';
import { MyLocationView, NearbyFeed, NearbyService } from '../services/nearby.service';

@ApiTags('nearby')
@ApiBearerAuth()
@Controller()
export class MyLocationController {
  constructor(
    private readonly nearby: NearbyService,
    private readonly areas: AreaSearchService,
  ) {}

  /** Home cities a creator can pick instead of sharing the device's location. */
  @Get('nearby/cities')
  cities(): readonly City[] {
    return this.nearby.listCities();
  }

  /** Cities and districts matching a name, to save with PUT /me/location. */
  @RequirePermission(Permission.CampaignApply)
  @Get('nearby/areas')
  searchAreas(
    @CurrentUser() principal: Principal,
    @Query() query: AreaSearchDto,
  ): Promise<AreaResults> {
    return this.areas.search(principal.userId, query);
  }

  /** Live campaigns near the creator's saved location, nearest first. */
  @RequirePermission(Permission.CampaignApply)
  @Get('nearby/campaigns')
  campaigns(
    @CurrentUser() principal: Principal,
    @Query() query: NearbyQueryDto,
  ): Promise<NearbyFeed> {
    return this.nearby.nearbyFor(principal.userId, query);
  }

  @RequirePermission(Permission.CampaignApply)
  @Get('me/location')
  get(@CurrentUser() principal: Principal): Promise<MyLocationView> {
    return this.nearby.getMyLocation(principal.userId);
  }

  /** Saves a coarse device location (5-character geohash), or a home city or district. */
  @RequirePermission(Permission.CampaignApply)
  @Put('me/location')
  set(@CurrentUser() principal: Principal, @Body() dto: SetLocationDto): Promise<MyLocationView> {
    return this.nearby.setMyLocation(principal.userId, dto);
  }

  /** Changes the Nearby range or the "new campaign near you" alert. */
  @RequirePermission(Permission.CampaignApply)
  @Patch('me/location')
  update(
    @CurrentUser() principal: Principal,
    @Body() dto: UpdateLocationSettingsDto,
  ): Promise<MyLocationView> {
    return this.nearby.updateSettings(principal.userId, dto);
  }

  /** "Forget my location": deletes the saved location and past join checks. */
  @RequirePermission(Permission.CampaignApply)
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete('me/location')
  forget(@CurrentUser() principal: Principal): Promise<void> {
    return this.nearby.forgetMyLocation(principal.userId);
  }
}
