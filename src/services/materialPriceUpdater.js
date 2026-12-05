const { randomUUID } = require('node:crypto');
const { selectMaterialPrice, decimal } = require('../utils/materialPricePolicy');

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
function createMaterialPriceUpdater({ priceStore, catalogStore, unitsStore, sources, extractor, now = () => new Date() }) {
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
      const counts = { processed: 0, updated: 0, unchanged: 0, skipped: 0, errors: 0, conflicts: 0 };
      let status = 'completed', error;
      const remaining = Math.max(1, slot.deadline - now().getTime());
      const deadlineSignal = AbortSignal.any([AbortSignal.timeout(Math.ceil(remaining)), ...(signal ? [signal] : [])]);
      try {
        await extractor.ensureReady({ signal: deadlineSignal });
        const [catalog, units, checks] = await Promise.all([catalogStore.getCatalogEntries(), unitsStore.getEstimateUnits(), priceStore.getPriceChecks({ limit: 1000 })]);
        const last = new Map();
        for (const check of checks) if (!last.has(check.catalogId)) last.set(check.catalogId, check.checkedAt || '');
        const entries = catalog.filter(entry => entry.type === 'material' && !entry.archived && entry.priceTracking?.enabled !== false && (!materialId || entry.id === materialId))
          .sort((a, b) => (last.get(a.id) || '').localeCompare(last.get(b.id) || '') || String(a.id).localeCompare(String(b.id)));
        const limit = Math.max(1, Math.min(1000, settings.maxMaterialsPerRun || 100));
        for (const entry of entries.slice(0, limit)) {
          if (deadlineSignal.aborted || now().getTime() >= slot.deadline) { status = 'partial'; error = 'Достигнут предел времени запуска; оставшиеся позиции проверятся в следующем запуске.'; break; }
          const checkedAt = now().toISOString();
          const base = { runId: record.id, catalogId: entry.id, checkedAt, oldPrice: entry.price ?? '', newPrice: '', offers: [] };
          counts.processed++;
          try {
            const unit = units.find(item => item.id === entry.unitId);
            if (!unit) {
              counts.skipped++;
              await priceStore.recordPriceCheck({ ...base, status: 'skipped', reason: 'Единица измерения не найдена в справочнике.' });
              continue;
            }
            const discovered = await sources.findOffers(entry, unit, settings, { signal: deadlineSignal });
            if (deadlineSignal.aborted || now().getTime() >= slot.deadline) {
              counts.skipped++;
              await priceStore.recordPriceCheck({ ...base, status: 'skipped', reason: 'Время запуска закончилось; найденная цена не применена.' });
              status = 'partial'; break;
            }
            const decision = selectMaterialPrice({ entry, unit, offers: discovered.offers || [], settings });
            if (decision.status !== 'candidate') {
              counts.skipped++;
              await priceStore.recordPriceCheck({ ...base, status: 'skipped', reason: discovered.reason || decision.reason, offers: decision.offers });
              continue;
            }
            const evidence = { sourceUrl: decision.offer.url, sourceTitle: decision.offer.title, supplier: decision.offer.supplier || decision.offer.supplierKey, offersCount: decision.offers.length, offers: decision.offers };
            if (decimal(entry.price) === decimal(decision.price)) {
              counts.unchanged++;
              await priceStore.recordPriceCheck({ ...base, status: 'unchanged', newPrice: decision.price, reason: 'Текущая цена подтверждена источниками.', offers: decision.offers });
            } else if (!apply) {
              counts.skipped++;
              await priceStore.recordPriceCheck({ ...base, status: 'skipped', newPrice: decision.price, reason: 'Пробный запуск: найдена подтверждённая цена, справочник не изменён.', offers: decision.offers });
            } else {
              const currentSettings = await priceStore.getPriceSettings();
              if ((!force && !currentSettings.enabled) || currentSettings.revision !== settings.revision || deadlineSignal.aborted || now().getTime() >= slot.deadline) {
                counts.skipped++;
                await priceStore.recordPriceCheck({ ...base, status: 'skipped', reason: 'Настройки изменились или время запуска закончилось; цена не применена.' });
                status = 'partial'; break;
              }
              const saved = await priceStore.applyMaterialPrice({ runId: record.id, catalogId: entry.id, expectedRevision: entry.revision, price: decision.price, checkedAt, evidence, notAfter: new Date(slot.deadline).toISOString() });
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
            counts.errors++;
            await priceStore.recordPriceCheck({ ...base, status: 'error', reason: String(failure.message || 'Ошибка проверки источников.').slice(0, 1000) });
            if (deadlineSignal.aborted) { status = 'partial'; break; }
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
