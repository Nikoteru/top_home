const { randomUUID } = require('node:crypto');
const { selectMaterialPrice, decimal, materialMatchTitle, materialPriceEligibilityIssue } = require('../utils/materialPricePolicy');
const { normalizePriceDiagnostics, priceDiagnosticTotals } = require('../utils/materialPriceDiagnostics');
const { materialPriceSourceIdentity, previousMaterialPriceSources } = require('../utils/materialPriceSourceIdentity');

function moscowParts(date) {
  return Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date).filter(item => item.type !== 'literal').map(item => [item.type, item.value]));
}
function scheduleSlot(date, { scheduled = false, force = false } = {}) {
  const p = moscowParts(date), hour = Number(p.hour), minute = Number(p.minute);
  if (!force && (hour < 6 || hour >= 20)) return null;
  if (scheduled && (![6, 10, 14, 18].includes(hour) || minute > 15)) return null;
  const day = `${p.year}-${p.month}-${p.day}`;
  const end = new Date(`${day}T20:00:00+03:00`).getTime();
  return { key: scheduled ? `${day}T${p.hour}:00+03:00` : `manual:${randomUUID()}`, deadline: force ? date.getTime() + 3 * 60 * 60 * 1000 : Math.min(end, date.getTime() + 3.75 * 60 * 60 * 1000) };
}
function createMaterialPriceUpdater({ priceStore, catalogStore, unitsStore, sources, now = () => new Date(), materialTimeoutMs = 300000 }) {
  if (!Number.isSafeInteger(materialTimeoutMs) || materialTimeoutMs < 1 || materialTimeoutMs > 600000) throw new Error('Некорректный лимит времени проверки материала.');
  async function run({ apply = false, scheduled = false, force = false, materialId, signal } = {}) {
    const settings = await priceStore.getPriceSettings();
    if (!settings.enabled && !force) return { status: 'disabled', message: 'Автообновление цен отключено.' };
    const started = now();
    const slot = scheduleSlot(started, { scheduled, force });
    if (!slot) return { status: 'outside-window', message: 'Сейчас нет запланированного запуска по московскому времени.' };
    return priceStore.runWithPriceLock(async () => {
      const record = await priceStore.createPriceRun({ slotKey: scheduled ? `${slot.key}:${apply ? 'apply' : 'dry-run'}` : slot.key, startedAt: started.toISOString(), mode: apply ? 'apply' : 'dry-run' });
      if (record.status === 409) return { status: 'duplicate', message: 'Этот запуск уже выполнялся.' };
      if (!record.id || typeof record.status === 'number') throw new Error(record.error || 'Не удалось создать журнал запуска. Выполните миграцию цен.');
      const counts = { processed: 0, confirmed: 0, updated: 0, unchanged: 0, skipped: 0, errors: 0, conflicts: 0,
        requestFailures: 0, sourceTimeouts: 0, modelTimeouts: 0, cachedSkips: 0, requestRetries: 0, materialTimeouts: 0 };
      let status = 'completed', error;
      const remaining = Math.max(1, slot.deadline - now().getTime());
      const deadlineSignal = AbortSignal.any([AbortSignal.timeout(Math.ceil(remaining)), ...(signal ? [signal] : [])]);
      try {
        // Model extraction is an optional fallback inside sources. Its readiness
        // must not delay or disable deterministic public supplier adapters.
        const [catalog, units, checks] = await Promise.all([catalogStore.getCatalogEntries(), unitsStore.getEstimateUnits(), priceStore.getPriceChecks({ limit: 1000 })]);
        const last = new Map();
        for (const check of checks) if (!last.has(check.catalogId)) last.set(check.catalogId, check.checkedAt || '');
        const entries = catalog.filter(entry => entry.type === 'material' && !entry.archived && entry.priceTracking?.enabled !== false && (!materialId || entry.id === materialId))
          .sort((a, b) => (last.get(a.id) || '').localeCompare(last.get(b.id) || '') || String(a.id).localeCompare(String(b.id)));
        const limit = Math.max(1, Math.min(1000, settings.maxMaterialsPerRun || 100));
        for (const entry of entries.slice(0, limit)) {
          if (deadlineSignal.aborted || now().getTime() >= slot.deadline) { status = 'partial'; error = signal?.aborted ? 'Проверка отменена; оставшиеся позиции не проверены.' : 'Достигнут предел времени запуска; оставшиеся позиции проверятся в следующем запуске.'; break; }
          const checkedAt = now().toISOString();
          const base = { runId: record.id, catalogId: entry.id, catalogTitle: entry.title, matchTitle: materialMatchTitle(entry),
            unitId: entry.unitId, checkedAt, oldPrice: entry.price ?? '', newPrice: '', offers: [] };
          const materialSignal = AbortSignal.any([deadlineSignal, AbortSignal.timeout(materialTimeoutMs)]);
          let materialTimedOut = false;
          counts.processed++;
          try {
            const unit = units.find(item => item.id === entry.unitId);
            if (!unit) {
              counts.skipped++;
              await priceStore.recordPriceCheck({ ...base, status: 'skipped', reason: 'Единица измерения не найдена в справочнике.' });
              continue;
            }
            base.unitValue = unit.value;
            base.sourceIdentity = materialPriceSourceIdentity(entry, unit.value);
            const eligibilityIssue = materialPriceEligibilityIssue(entry, unit);
            if (eligibilityIssue) {
              counts.skipped++;
              await priceStore.recordPriceCheck({ ...base, status: 'skipped', reason: eligibilityIssue });
              continue;
            }
            let previousSources = previousMaterialPriceSources(entry, unit, checks);
            if (!previousSources.length) {
              const materialChecks = await priceStore.getPriceChecks({ catalogId: entry.id, limit: 1000 });
              previousSources = previousMaterialPriceSources(entry, unit, materialChecks);
            }
            const discovered = await sources.findOffers(entry, unit, settings, { signal: materialSignal, previousSources });
            base.offers = Array.isArray(discovered.offers) ? discovered.offers : [];
            if (discovered.diagnostics) base.diagnostics = normalizePriceDiagnostics(discovered.diagnostics);
            if (deadlineSignal.aborted || now().getTime() >= slot.deadline) {
              counts.skipped++;
              await priceStore.recordPriceCheck({ ...base, status: 'skipped', reason: signal?.aborted ? 'Проверка отменена; найденная цена не применена.' : 'Время запуска закончилось; найденная цена не применена.' });
              status = 'partial'; break;
            }
            if (materialSignal.aborted) {
              materialTimedOut = true;
              counts.skipped++;
              await priceStore.recordPriceCheck({ ...base, status: 'skipped', reason: 'Проверка материала превысила лимит времени; цена сохранена. Следующие материалы будут проверены отдельно.' });
              continue;
            }
            const decision = selectMaterialPrice({ entry, unit, offers: discovered.offers || [], settings });
            if (decision.status !== 'candidate') {
              counts.skipped++;
              await priceStore.recordPriceCheck({ ...base, status: 'skipped', reason: discovered.reason || decision.reason, offers: decision.offers });
              continue;
            }
            counts.confirmed++;
            if (decision.offer.conversion) base.conversion = decision.offer.conversion;
            const evidence = { sourceUrl: decision.offer.url, sourceTitle: decision.offer.title, supplier: decision.offer.supplier || decision.offer.supplierKey, offersCount: decision.offers.length, offers: decision.offers, sourceIdentity: base.sourceIdentity,
              taxStatus: decision.offer.taxStatus || (decision.offer.vatIncluded === true ? 'included' : 'not-stated'),
              ...(decision.offer.conversion ? { conversion: decision.offer.conversion } : {}),
              ...(base.diagnostics ? { diagnostics: base.diagnostics } : {}) };
            if (decimal(entry.price) === decimal(decision.price)) {
              // A no-change check must validate the live catalog too: an admin
              // may have changed the price or identity while pages were fetched.
              const confirmed = await priceStore.confirmMaterialPrice({ runId: record.id, catalogId: entry.id, expectedRevision: entry.revision, expectedSettingsRevision: settings.revision,
                price: decision.price, checkedAt, evidence, signal: materialSignal, notAfter: new Date(slot.deadline).toISOString() });
              materialSignal.throwIfAborted();
              if (now().getTime() >= slot.deadline) throw new Error('Время запуска закончилось; цена не подтверждена.');
              if (!confirmed.status && confirmed.unchanged) {
                counts.unchanged++;
                await priceStore.recordPriceCheck({ ...base, status: 'unchanged', newPrice: decision.price, reason: 'Текущая цена подтверждена источниками.', offers: decision.offers });
              } else {
                const conflict = confirmed.status === 409;
                if (conflict) counts.conflicts++; else counts.skipped++;
                await priceStore.recordPriceCheck({ ...base, status: conflict ? 'conflict' : 'skipped', newPrice: decision.price,
                  offers: decision.offers, reason: confirmed.error || 'Позиция изменилась после начала проверки; цена не подтверждена.' });
              }
            } else if (!apply) {
              counts.skipped++;
              await priceStore.recordPriceCheck({ ...base, status: 'skipped', newPrice: decision.price, reason: 'Пробный запуск: найдена подтверждённая цена, справочник не изменён.', offers: decision.offers });
            } else {
              const currentSettings = await priceStore.getPriceSettings();
              if ((!force && !currentSettings.enabled) || currentSettings.revision !== settings.revision || deadlineSignal.aborted || now().getTime() >= slot.deadline) {
                counts.skipped++;
                await priceStore.recordPriceCheck({ ...base, status: 'skipped', reason: signal?.aborted ? 'Проверка отменена; найденная цена не применена.' : 'Настройки изменились или время запуска закончилось; цена не применена.' });
                status = 'partial'; break;
              }
              materialSignal.throwIfAborted();
              const saved = await priceStore.applyMaterialPrice({ runId: record.id, catalogId: entry.id, expectedRevision: entry.revision, expectedSettingsRevision: settings.revision, price: decision.price, checkedAt, evidence, signal: materialSignal, notAfter: new Date(slot.deadline).toISOString() });
              if (!saved.status && saved.unchanged) {
                counts.unchanged++;
                await priceStore.recordPriceCheck({ ...base, status: 'unchanged', newPrice: decision.price, reason: 'Текущая цена подтверждена источниками.', offers: decision.offers });
              } else if (!saved.status) counts.updated++;
              else {
                const conflict = saved.status === 409;
                if (conflict) counts.conflicts++; else counts.skipped++;
                await priceStore.recordPriceCheck({ ...base, status: conflict ? 'conflict' : 'skipped', newPrice: decision.price, offers: decision.offers, reason: saved.error || 'Позиция была изменена администратором; цена не перезаписана.' });
              }
            }
          } catch (failure) {
            if (failure.diagnostics) base.diagnostics = normalizePriceDiagnostics(failure.diagnostics);
            if (Array.isArray(failure.offers)) base.offers = failure.offers;
            if (deadlineSignal.aborted || now().getTime() >= slot.deadline) {
              counts.skipped++;
              const reason = signal?.aborted ? 'Проверка отменена; найденная цена не применена.' : 'Время запуска закончилось; найденная цена не применена.';
              await priceStore.recordPriceCheck({ ...base, status: 'skipped', reason });
              status = 'partial'; error = reason; break;
            }
            if (materialSignal.aborted && !deadlineSignal.aborted) {
              materialTimedOut = true;
              counts.skipped++;
              await priceStore.recordPriceCheck({ ...base, status: 'skipped', reason: 'Проверка материала превысила лимит времени; цена сохранена. Следующие материалы будут проверены отдельно.' });
              continue;
            }
            counts.errors++;
            await priceStore.recordPriceCheck({ ...base, status: 'error', reason: String(failure.message || 'Ошибка проверки источников.').slice(0, 1000) });
            if (deadlineSignal.aborted) { status = 'partial'; break; }
          } finally {
            const requests = priceDiagnosticTotals(base.diagnostics);
            for (const [key, count] of Object.entries(requests)) counts[key] += count;
            if (materialTimedOut) counts.materialTimeouts++;
          }
        }
        if ((entries.length > counts.processed || counts.errors) && status === 'completed') status = 'partial';
      } catch (failure) { status = 'error'; error = String(failure.message || 'Не удалось обновить цены.').slice(0, 1000); }
      const summary = { status, counts, ...(error ? { error } : {}), finishedAt: now().toISOString() };
      await priceStore.finishPriceRun(record.id, summary);
      return { id: record.id, mode: apply ? 'apply' : 'dry-run', ...summary };
    });
  }
  return { run };
}
module.exports = { createMaterialPriceUpdater, moscowParts, scheduleSlot };
