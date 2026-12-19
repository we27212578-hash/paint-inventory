// 試用模式的範例庫存：讓第一次打開 ?demo 的人（例如助教）不用自己建檔，就能試 AI 配色助理。
// 色碼與色名都取自原廠色表或包裝；色票（swatch_hex）是目測的近似色，只供示範，不是原廠數值。
// 刻意不放任何銀色／金屬色，用來示範「缺色 → 購買建議」。
import { S, be, add, loadAll } from './store.js';

// [品牌, 系列, 色碼, 色名, 種類, 光澤, 色票, 剩餘狀態]
const ROWS = [
  ['Vallejo', 'Model Color', '70.951', 'White', 'general', 'matt', '#f2f1ec', 'full'],
  ['Vallejo', 'Model Color', '70.919', 'Cold White', 'general', 'matt', '#eef1f4', 'half'],
  ['Vallejo', 'Model Color', '70.950', 'Black', 'general', 'matt', '#1c1c1c', 'full'],
  ['Vallejo', 'Model Color', '70.926', 'Red', 'general', 'matt', '#b3242c', 'low'],
  ['Vallejo', 'Model Color', '70.946', 'Dark Red', 'general', 'matt', '#6e2024', 'full'],
  ['Vallejo', 'Model Color', '70.930', 'Dark Blue', 'general', 'matt', '#1f2b4e', 'full'],
  ['Vallejo', 'Model Color', '70.925', 'Blue', 'general', 'matt', '#24498c', 'half'],
  ['Vallejo', 'Model Color', '70.948', 'Golden Yellow', 'general', 'matt', '#e3a52c', 'full'],
  ['Vallejo', 'Model Color', '70.992', 'Neutral Grey', 'general', 'matt', '#6e7275', 'full'],
  ['Vallejo', 'Model Color', '70.990', 'Light Grey', 'general', 'matt', '#a8aba7', 'full'],
  ['Vallejo', 'Model Color', '70.887', 'US Olive Drab', 'general', 'matt', '#4f4e36', 'full'],
  ['Vallejo', 'Model Color', '70.978', 'Dark Yellow', 'general', 'matt', '#b8944f', 'half'],
  ['Vallejo', 'Model Color', '70.984', 'Flat Brown', 'general', 'matt', '#5a3a23', 'full'],
  ['Vallejo', 'Model Color', '70.955', 'Flat Flesh', 'general', 'matt', '#d8a084', 'full'],
  ['Vallejo', 'Model Color', '70.520', 'Matt Varnish', 'varnish', 'matt', null, 'full'],
  ['Vallejo', 'Model Color', '70.522', 'Satin Varnish', 'varnish', 'satin', null, 'low'],
  ['AK Interactive', '3rd Generation Acrylics', 'AK11001', 'White', 'general', 'matt', '#f4f3ef', 'full'],
  ['AK Interactive', '3rd Generation Acrylics', 'AK11029', 'Black', 'general', 'matt', '#1a1a1b', 'half'],
  ['AK Interactive', '3rd Generation Acrylics', 'AK11087', 'Scarlet Red', 'general', 'matt', '#c0262a', 'empty'],
  ['AK Interactive', '3rd Generation Acrylics', 'AK11022', 'Dark Grey', 'general', 'matt', '#3d4043', 'full'],
  ['AK Interactive', '3rd Generation Acrylics', 'AK11147', 'Olive Green', 'general', 'matt', '#5b6138', 'full'],
  ['Tamiya', '壓克力 X / XF', 'XF-1', 'Flat Black', 'general', 'matt', '#1d1d1d', 'full'],
  ['Tamiya', '壓克力 X / XF', 'XF-2', 'Flat White', 'general', 'matt', '#f1f0ea', 'full'],
  ['Tamiya', '壓克力 X / XF', 'X-7', 'Red', 'general', 'gloss', '#c4141c', 'full'],
  ['Tamiya', '壓克力 X / XF', 'X-8', 'Lemon Yellow', 'general', 'gloss', '#f2d21c', 'full'],
  ['Tamiya', '壓克力 X / XF', 'XF-63', 'German Grey', 'general', 'matt', '#3f4447', 'half'],
  ['Tamiya', '壓克力 X / XF', 'X-22', 'Clear', 'varnish', 'gloss', null, 'full'],
  ['Tamiya', '墨線液 Panel Line Accent', '87131', 'Panel Line Accent Color Black', 'wash', 'other', '#141414', 'full'],
  ['Mr.Hobby', 'Mr.Surfacer', '', 'Mr.Surfacer 1000', 'primer', 'matt', '#8d8f8f', 'full'],
];

const AUX = [
  ['Tamiya', '壓克力 X / XF', 'X-20A', 'Thinner', 'thinner'],
  ['Vallejo', 'Model Color', '70.524', 'Thinner Medium', 'medium'],
];

export async function loadSampleData() {
  if (!be.demo) throw new Error('範例資料只能在試用模式載入。');
  const brandId = (name) => S.brands.find((b) => b.name === name)?.id || null;
  const series = (bName, sName) => S.series.find((s) => s.brand_id === brandId(bName) && s.name === sName) || null;
  const exists = (bName, code, name) =>
    S.paints.some((p) => p.brand_id === brandId(bName) && (p.code || '') === code && (p.name || '') === name);
  let n = 0;
  for (const [b, s, code, name, category, finish, hex, status] of ROWS) {
    if (exists(b, code, name)) continue;
    const se = series(b, s);
    await add('paints', {
      item_class: 'paint', brand_id: brandId(b), series_id: se?.id || null, code: code || null, name, category,
      medium: se?.default_medium || 'acrylic', finish, swatch_hex: hex, quantity: status === 'empty' ? 0 : 1, status,
      owned: true, notes: '範例資料（色票為近似色，非原廠數值）',
    });
    n++;
  }
  for (const [b, s, code, name, category] of AUX) {
    if (exists(b, code, name)) continue;
    const se = series(b, s);
    await add('paints', {
      item_class: 'auxiliary', brand_id: brandId(b), series_id: se?.id || null, code, name, category,
      medium: se?.default_medium || 'acrylic', quantity: 1, status: 'full', owned: true, notes: '範例資料',
    });
    n++;
  }
  await loadAll();
  return n;
}
