const { stripPriceHtml } = require('../utils/materialPriceHtml');

const POLICIES = Object.freeze({
  'emwoody.ru': { path: '/public-oferta/', pattern: /Цена товара указывается в рублях и включает в себя налог на добавленную стоимость\./iu },
  'shop.rvul.ru': { path: '/business/', pattern: /Да, на сайте все цены указаны с учетом НДС\./iu },
});
const supported = value => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && POLICIES[url.hostname] ? url : null;
  } catch { return null; }
};
function plain(value) {
  return stripPriceHtml(value).replace(/&#(\d+);/gu, (all, value) => Number(value) <= 0x10ffff ? String.fromCodePoint(Number(value)) : '')
    .replace(/&nbsp;/giu, ' ').replace(/\s+/gu, ' ').trim();
}
function createSupplierPolicyCache() {
  const cache = new Map();
  return {
    supports(value) { return Boolean(supported(value)); },
    async get(productUrl, { fetch, signal } = {}) {
      const product = supported(productUrl);
      if (!product) return undefined;
      signal?.throwIfAborted();
      const previous = cache.get(product.hostname);
      if (previous?.expires > Date.now()) return previous.promise;
      const config = POLICIES[product.hostname], url = product.origin + config.path;
      const item = { expires: Date.now() + 15 * 60 * 1000 };
      item.promise = Promise.resolve().then(async () => {
        try {
          const response = await fetch(url);
          const resolved = new URL(response && typeof response === 'object' && response.url || url);
          if (resolved.href !== url) throw Object.assign(new Error('Policy URL changed'), { code: 'SUPPLIER_POLICY_URL' });
          const html = typeof response === 'string' ? response : response?.html || response?.text;
          if (typeof html !== 'string' || Buffer.byteLength(html, 'utf8') > 1024 * 1024) throw Object.assign(new Error('Policy response exceeds limit'), { code: 'SUPPLIER_POLICY_BODY' });
          const quote = plain(html).match(config.pattern)?.[0];
          if (!quote) throw Object.assign(new Error('VAT policy not proven'), { code: 'SUPPLIER_VAT_NOT_PROVEN' });
          return Object.freeze({ url, quote, vatIncluded: true });
        } catch (error) {
          if (signal?.aborted || error?.name === 'AbortError') cache.delete(product.hostname);
          else item.expires = Date.now() + 60 * 1000;
          throw error;
        }
      });
      cache.set(product.hostname, item);
      return item.promise;
    },
  };
}
function validSupplierPolicy(productUrl, policy) {
  const product = supported(productUrl);
  if (!product || !policy || policy.vatIncluded !== true || typeof policy.quote !== 'string') return false;
  const config = POLICIES[product.hostname];
  return policy.url === product.origin + config.path && policy.quote.match(config.pattern)?.[0] === policy.quote;
}

module.exports = { createSupplierPolicyCache, validSupplierPolicy };
