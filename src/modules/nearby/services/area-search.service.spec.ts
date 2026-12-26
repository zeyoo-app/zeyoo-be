import { AreaSearch } from '@platform/geo';
import { AreaSearchService, MAX_SEARCHES_PER_MINUTE } from './area-search.service';

const areas = (over: Partial<AreaSearch>): AreaSearch =>
  ({ enabled: false, suggest: jest.fn(), resolve: jest.fn(), ...over }) as AreaSearch;

describe('AreaSearchService', () => {
  it.each([
    ['riy', 'riyadh'],
    ['جده', 'jeddah'],
    ['الاسكندرية', 'alexandria'],
  ])('finds "%s" in the city list without Google', async (q, cityId) => {
    const service = new AreaSearchService(areas({}));

    const found = await service.search('u-1', { q, lang: 'en' });

    expect(found.provider).toBe('LIST');
    expect(found.results.map((result) => result.cityId)).toEqual([cityId]);
  });

  it('falls back to the city list when Google fails', async () => {
    const service = new AreaSearchService(
      areas({ enabled: true, suggest: jest.fn().mockRejectedValue(new Error('down')) }),
    );

    await expect(service.search('u-1', { q: 'dubai', lang: 'en' })).resolves.toMatchObject({
      provider: 'LIST',
      results: [{ cityId: 'dubai', name: 'Dubai', detail: 'United Arab Emirates' }],
    });
  });

  it('limits how often one creator can search', async () => {
    const service = new AreaSearchService(areas({}));
    for (let i = 0; i < MAX_SEARCHES_PER_MINUTE; i++) {
      await service.search('u-1', { q: 'riyadh', lang: 'en' });
    }

    await expect(service.search('u-1', { q: 'riyadh', lang: 'en' })).rejects.toThrow('Too many');
    await expect(service.search('u-2', { q: 'riyadh', lang: 'en' })).resolves.toBeDefined();
  });
});
