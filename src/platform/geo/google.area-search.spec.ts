import { GoogleAreaSearch } from './google.area-search';

const olaya = (district: string, city: string): object => ({
  id: 'ChIJolaya',
  types: ['sublocality_level_1', 'sublocality', 'political'],
  location: { latitude: 24.6951, longitude: 46.6853 },
  addressComponents: [
    { longText: district, types: ['sublocality_level_1', 'sublocality', 'political'] },
    { longText: city, types: ['locality', 'political'] },
    { longText: 'Saudi Arabia', shortText: 'SA', types: ['country', 'political'] },
  ],
});

function respond(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status });
}

describe('GoogleAreaSearch', () => {
  const search = new GoogleAreaSearch('key');
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    fetchMock = jest.spyOn(global, 'fetch');
  });
  afterEach(() => {
    fetchMock.mockRestore();
  });

  it('asks only for cities and districts', async () => {
    fetchMock.mockResolvedValue(
      respond(200, {
        suggestions: [
          {
            placePrediction: {
              placeId: 'ChIJolaya',
              structuredFormat: {
                mainText: { text: 'Al Olaya' },
                secondaryText: { text: 'Riyadh Saudi Arabia' },
              },
            },
          },
          { queryPrediction: {} },
        ],
      }),
    );

    await expect(search.suggest('olaya', 'en', 'session-1')).resolves.toEqual([
      { placeId: 'ChIJolaya', name: 'Al Olaya', detail: 'Riyadh Saudi Arabia' },
    ]);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.sessionToken).toBe('session-1');
    expect(body.includedPrimaryTypes).toHaveLength(5);
    expect(body.includedPrimaryTypes).not.toContain('street_address');
  });

  it('resolves a district with its names in both languages', async () => {
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve(
        respond(
          200,
          url.includes('languageCode=ar') ? olaya('العليا', 'الرياض') : olaya('Al Olaya', 'Riyadh'),
        ),
      ),
    );

    await expect(search.resolve('ChIJolaya', 'session-1')).resolves.toEqual({
      placeId: 'ChIJolaya',
      nameEn: 'Al Olaya, Riyadh',
      nameAr: 'العليا، الرياض',
      countryCode: 'SA',
      lat: 24.6951,
      lng: 46.6853,
    });
  });

  it('refuses a street address and an unknown place', async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(respond(200, { ...olaya('Al Olaya', 'Riyadh'), types: ['street_address'] })),
    );
    await expect(search.resolve('ChIJstreet')).resolves.toBeNull();

    fetchMock.mockImplementation(() => Promise.resolve(respond(404, {})));
    await expect(search.resolve('ChIJgone')).resolves.toBeNull();
  });

  it('reports a Google failure so the caller can fall back', async () => {
    fetchMock.mockResolvedValue(respond(403, {}));
    await expect(search.suggest('olaya', 'en')).rejects.toThrow('403');
  });
});
