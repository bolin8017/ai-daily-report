import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  annotateAmounts,
  mopsTwseOpenapiProvider,
} from '../src/fetchers/providers/mops-twse-openapi.js';
import { normalizeItemUrl } from '../src/lib/seen-items.js';

describe('annotateAmounts', () => {
  it.each([
    // The filing the 2026-12-19 report published as 1,068 億元.
    ['新竹廠區擬新增新台幣10,683,729仟元', '新竹廠區擬新增新台幣10,683,729仟元（即 106.84 億元）'],
    ['約新台幣365,000,000元', '約新台幣365,000,000元（即 3.65 億元）'],
    ['新台幣30,280百萬元', '新台幣30,280百萬元（即 302.8 億元）'],
    ['新台幣67,547仟元', '新台幣67,547仟元（即 6,754.7 萬元）'],
    ['增資後為美元167,000仟元', '增資後為美元167,000仟元（即 1.67 億美元）'],
    ['總金額:10,683,729仟元', '總金額:10,683,729仟元（即 106.84 億元）'],
    ['美金167,000仟元', '美金167,000仟元（即 1.67 億美元）'],
    ['美金16,000,060元', '美金16,000,060元（即 1,600.01 萬美元）'],
  ])('%s', (filed, annotated) => {
    expect(annotateAmounts(filed)).toBe(annotated);
  });

  it.each([
    '每股面額由新台幣10元變更為新台幣2.5元',
    'A券由每股新台幣3,418.75元調整為新台幣3,266.96元',
    '人民幣50,000仟元',
    '總金額為馬幣50,000仟元',
    'SGD 50,000仟元',
    // The currency is named, but not right before the number: which one the
    // figure is in cannot be read off reliably, so no 億元 is put next to it.
    '美金約5,000,000元',
    '人民幣總額不超過50,000仟元',
    '交易總金額（元）：323,259,473',
    '事實發生日:115/12/18',
  ])('leaves %s as filed', (text) => {
    expect(annotateAmounts(text)).toBe(text);
  });

  it('does not carry a foreign currency into the next clause or past a number', () => {
    expect(annotateAmounts('以美元計價；總金額50,000仟元')).toBe(
      '以美元計價；總金額50,000仟元（即 5,000 萬元）',
    );
    expect(annotateAmounts('美金10元，合計50,000仟元')).toBe(
      '美金10元，合計50,000仟元（即 5,000 萬元）',
    );
  });

  it('annotates each amount of a mixed sentence on its own', () => {
    expect(annotateAmounts('美金53,286仟元(折合新台幣1,763,776仟元)')).toBe(
      '美金53,286仟元（即 5,328.6 萬美元）(折合新台幣1,763,776仟元（即 17.64 億元）)',
    );
  });
});

describe('mopsTwseOpenapiProvider', () => {
  afterEach(() => vi.unstubAllGlobals());

  // `meta` is what run-chain passes on to collect.
  it('reports a venue that could not be read in meta', async () => {
    vi.stubGlobal('fetch', async (url) => ({
      ok: url.includes('twse'),
      status: 503,
      json: async () => [{ 公司代號: '3231', 公司名稱: '緯創', 說明: '' }],
    }));
    const r = await mopsTwseOpenapiProvider({}, {});
    expect(r).toMatchObject({ ok: true, meta: { failed_venues: ['TPEx'] } });
    expect(r.items).toHaveLength(1);
  });

  it('delivers filings with their amounts converted', async () => {
    vi.stubGlobal('fetch', async (url) => ({
      ok: true,
      json: async () =>
        url.includes('twse')
          ? [{ 公司代號: '3231', 公司名稱: '緯創', 說明: '擬新增新台幣10,683,729仟元' }]
          : [],
    }));
    const { items } = await mopsTwseOpenapiProvider({}, {});
    expect(items[0].detail).toBe('擬新增新台幣10,683,729仟元（即 106.84 億元）');
  });

  // MOPS dropped /mops/web/t05st01?co_id= for a single-page app; every link of
  // the 75 reports up to 2026-12-22 led to its home page. This address opens the
  // company's page with its recent filings (checked in a browser 2026-12-22).
  it("links a filing to its company's page, distinct per company", async () => {
    vi.stubGlobal('fetch', async (url) => ({
      ok: true,
      json: async () =>
        url.includes('twse')
          ? [{ 公司代號: '3711', 公司名稱: '日月光投控' }]
          : [{ SecuritiesCompanyCode: '8299', CompanyName: '群聯' }],
    }));
    const { items } = await mopsTwseOpenapiProvider({}, {});
    expect(items.map((i) => i.url)).toEqual([
      'https://mops.twse.com.tw/mops/?companyId=3711#/web/t146sb05',
      'https://mops.twse.com.tw/mops/?companyId=8299#/web/t146sb05',
    ]);
    expect(new Set(items.map((i) => normalizeItemUrl(i.url))).size).toBe(2);
  });
});
