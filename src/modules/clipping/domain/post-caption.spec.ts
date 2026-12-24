import { missingTags, requiredTags, withRequiredTags } from './post-caption';

const rules = { hashtags: ['Zeyoo', '#قهوة'], mentions: ['zeyoo.app'], requiredCaption: null };

describe('requiredTags', () => {
  it('puts the right sign in front, once', () => {
    expect(requiredTags(rules)).toEqual(['#Zeyoo', '#قهوة', '@zeyoo.app']);
  });
});

describe('missingTags', () => {
  it('passes a caption with every tag, whatever the case', () => {
    expect(missingTags('Great! #ZEYOO #قهوة with @Zeyoo.App', rules)).toEqual([]);
  });

  it('ignores Arabic vowel marks', () => {
    expect(missingTags('#zeyoo #قَهوَة @zeyoo.app', rules)).toEqual([]);
  });

  it('does not accept a longer tag in place of the required one', () => {
    expect(missingTags('#zeyoo2026 #قهوة @zeyoo.app', rules)).toEqual(['#Zeyoo']);
  });

  it('asks for the required sentence too', () => {
    const withText = { hashtags: [], mentions: [], requiredCaption: 'Full episode on YouTube' };
    expect(missingTags('full  episode on youtube!', withText)).toEqual([]);
    expect(missingTags('Watch it', withText)).toEqual(['Full episode on YouTube']);
  });
});

describe('withRequiredTags', () => {
  it('adds only what is missing', () => {
    expect(withRequiredTags('Nice #zeyoo', rules)).toBe('Nice #zeyoo\n#قهوة @zeyoo.app');
    expect(withRequiredTags('', { hashtags: [], mentions: [], requiredCaption: null })).toBe('');
  });
});
