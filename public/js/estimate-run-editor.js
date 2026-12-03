(() => {
  const form = document.querySelector('[data-estimate-run-form]');
  const { template, runId, revision, entries = {}, catalog } = JSON.parse(form.querySelector('[data-estimate-run-data]').value);
  const { columns, getWorksheetRows, evaluateEstimate, isBaseCell } = window.estimateFormulas;
  const { formatTotal } = window.estimateTotals;
  const fields = Object.keys(columns);
  const labels = { price: 'Цена за единицу', quantity: 'Количество', amount: 'Сумма' };
  const cellReference = /\b([DEF])([1-9][0-9]*)\b/gi;
  const catalogById = new Map(catalog.entries.map((entry) => [String(entry.id), entry]));
  const unitsById = new Map(catalog.units.map((unit) => [String(unit.id), unit]));
  const table = form.querySelector('.estimate-table');
  const title = form.querySelector('[data-run-title]');
  const saveButton = form.querySelector('[type="submit"]');
  const saveError = form.querySelector('[data-run-save-error]');
  const calculationError = form.querySelector('[data-run-calculation-error]');
  const priceFormat = new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 8 });
  const quantityFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 8 });
  let worksheet = getWorksheetRows(template);
  const entriesByItem = new Map([...worksheet].map(([row, { item }]) => [item, { ...(entries[row] || {}) }]));
  let activeEditor = null;
  let saving = false;

  function showSaveError(message) {
    saveError.textContent = message;
    saveError.hidden = false;
    saveError.focus();
  }

  function setEntry(item, field, value) {
    const values = entriesByItem.get(item) || {};
    if (value.trim()) values[field] = value.trim();
    else delete values[field];
    entriesByItem.set(item, values);
  }

  function readEntries() {
    const result = {};
    for (const [row, { item }] of worksheet) {
      for (const field of fields) {
        const value = entriesByItem.get(item)?.[field];
        if (isBaseCell(item, field) && typeof value === 'string' && value.trim()) (result[row] ??= {})[field] = value.trim();
      }
    }
    return result;
  }

  function setBaseCell(item, field, base) {
    item.baseCells = fields.filter((key) => key === field ? base : isBaseCell(item, key));
    delete item.base;
  }

  function showCellError(cell, error) {
    cell.toggleAttribute('data-run-invalid', Boolean(error));
    if (error) {
      cell.title = error.message;
      cell.setAttribute('aria-invalid', 'true');
    } else {
      cell.removeAttribute('title');
      cell.removeAttribute('aria-invalid');
    }
  }

  function updateTotals(amountCents) {
    const groups = new Map();
    const stages = new Map();
    let total = 0n;
    for (const [row, { stageIndex, groupIndex }] of worksheet) {
      const amount = BigInt(amountCents[row] ?? 0);
      const group = stageIndex + ':' + groupIndex;
      groups.set(group, (groups.get(group) ?? 0n) + amount);
      stages.set(stageIndex, (stages.get(stageIndex) ?? 0n) + amount);
      total += amount;
    }
    for (const cell of form.querySelectorAll('[data-run-group-total]')) cell.textContent = formatTotal(groups.get(cell.dataset.runGroupTotal) ?? 0n);
    for (const cell of form.querySelectorAll('[data-run-stage-total]')) cell.textContent = formatTotal(stages.get(Number(cell.dataset.runStageTotal)) ?? 0n);
    form.querySelector('[data-run-total]').textContent = formatTotal(total);
  }

  function updateCalculation() {
    const { rows, errors, amountCents } = evaluateEstimate(template, readEntries());
    for (const cell of form.querySelectorAll('[data-run-cell]')) {
      const { runRow, runCell, runAddress } = cell.dataset;
      const error = errors[runAddress];
      if (activeEditor?.cell !== cell) {
        const input = cell.querySelector('[data-run-entry]');
        if (input) {
          if (runCell === 'amount') input.placeholder = amountCents[runRow] === null ? '—' : formatTotal(BigInt(amountCents[runRow]));
          showCellError(input, error);
        } else {
          const value = rows[runRow]?.[runCell];
          if (error) cell.textContent = '#ОШИБКА';
          else if (value == null) cell.textContent = '—';
          else if (runCell === 'amount') cell.textContent = formatTotal(BigInt(amountCents[runRow]));
          else cell.textContent = (runCell === 'price' ? priceFormat : quantityFormat).format(value);
        }
      }
      showCellError(cell, error);
    }
    updateTotals(amountCents);
    const firstError = Object.entries(errors)[0];
    const message = firstError ? `${firstError[0]} — ${firstError[1].message}` : '';
    if (calculationError.textContent !== message) calculationError.textContent = message;
    calculationError.hidden = !firstError;
    return !firstError;
  }

  function catalogLabel(entry) {
    return entry.title + (entry.category ? ` — ${entry.category}` : '');
  }

  function fillCatalogSelect(select, item, type) {
    select.replaceChildren(new Option(type === 'work' ? 'Выберите работу' : 'Выберите материал', ''));
    select.options[0].disabled = true;
    for (const entry of catalog.entries) {
      if (entry.type === type && !entry.archived) select.add(new Option(catalogLabel(entry), String(entry.id)));
    }
    const savedId = String(item.catalogId || '');
    const linked = catalogById.get(savedId);
    const available = linked && linked.type === type && !linked.archived;
    const sameIdentity = available && item.title === linked.title
      && String(item.unitId || '') === String(linked.unitId || '')
      && item.unit === (unitsById.get(String(linked.unitId))?.value || '');
    if (sameIdentity) {
      select.value = savedId;
    } else if (item.title || savedId) {
      const status = !savedId ? '' : !linked ? ' (нет в справочнике)' : linked.archived ? ' (в архиве)'
        : linked.type !== type ? ' (тип позиции изменён)' : ' (данные справочника обновлены)';
      let value = !available && savedId && (!linked || linked.type === type) ? savedId : '__saved_run_position__';
      while (value !== savedId && catalogById.has(value)) value += '_';
      const option = new Option(`Из сохранённой сметы: ${item.title || linked?.title || 'Без наименования'}${status}`, value, false, true);
      option.disabled = true;
      select.add(option);
    } else {
      select.value = '';
    }
    select.title = select.selectedOptions[0]?.textContent || '';
  }

  function numericCell(item, field, row) {
    const cell = document.createElement('td');
    const address = columns[field] + row;
    cell.dataset.runCell = field;
    cell.dataset.runRow = row;
    cell.dataset.runAddress = address;
    const label = `${labels[field]}, ${item.title} (${address})`;
    if (isBaseCell(item, field)) {
      cell.className = 'estimate-cell-input estimate-run-base';
      const input = document.createElement('input');
      input.type = 'text';
      input.inputMode = 'decimal';
      input.autocomplete = 'off';
      input.dataset.runEntry = field;
      input.dataset.runRow = row;
      input.dataset.runAddress = address;
      input.value = entriesByItem.get(item)?.[field] || '';
      input.placeholder = '—';
      input.setAttribute('aria-label', label);
      cell.append(input);
    } else {
      cell.className = 'estimate-run-value';
      cell.dataset.runResult = field;
      cell.tabIndex = 0;
      cell.setAttribute('aria-label', label);
      cell.textContent = '—';
    }
    return cell;
  }

  function itemRow(item, row, position, type) {
    const result = document.createElement('tr');
    result.className = 'estimate-item';
    result.dataset.runItem = '';
    result.dataset.runRow = row;
    result.dataset.type = type;
    result.append(indexCell(row), textCell('td', String(position + 1), 'estimate-position-index'));
    const nameCell = textCell('th', '', 'estimate-cell-input');
    nameCell.scope = 'row';
    const select = document.createElement('select');
    select.dataset.runCatalog = '';
    select.required = true;
    select.setAttribute('aria-label', 'Наименование из справочника');
    fillCatalogSelect(select, item, type);
    nameCell.append(select);
    const unitCell = textCell('td', '', 'estimate-cell-input');
    const unit = document.createElement('input');
    unit.type = 'text';
    unit.dataset.runUnit = '';
    unit.readOnly = true;
    unit.value = item.unit || '';
    unit.setAttribute('aria-label', 'Единица измерения');
    unitCell.append(unit);
    result.append(nameCell, unitCell, ...fields.map((field) => numericCell(item, field, row)));
    const actions = textCell('td', '', 'estimate-run-row-actions');
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'btn btn-ghost';
    remove.dataset.runDeleteItem = '';
    remove.textContent = '×';
    remove.title = 'Удалить позицию';
    remove.setAttribute('aria-label', `Удалить позицию: ${item.title}`);
    actions.append(remove);
    result.append(actions);
    return result;
  }

  function textCell(tag, text, className = '') {
    const cell = document.createElement(tag);
    cell.textContent = text;
    if (className) cell.className = className;
    return cell;
  }

  function indexCell(row) {
    const cell = textCell('td', String(row), 'estimate-row-index');
    cell.setAttribute('aria-hidden', 'true');
    return cell;
  }

  function headingRow(className, row, text) {
    const result = document.createElement('tr');
    result.className = className;
    const heading = textCell('th', text);
    heading.colSpan = 7;
    heading.scope = 'row';
    if (className === 'estimate-group-heading') heading.dataset.groupTitle = '';
    result.append(indexCell(row), heading);
    return result;
  }

  function totalRow(className, row, text, datasetKey, key) {
    const result = document.createElement('tr');
    result.className = className;
    const label = textCell('th', text);
    label.scope = 'row';
    label.colSpan = 5;
    const value = textCell('td', '0,00 ₽');
    value.dataset[datasetKey] = key;
    value.dataset[datasetKey === 'runGroupTotal' ? 'groupTotal' : 'stageTotal'] = '';
    result.append(indexCell(row), label, value, textCell('td', ''));
    return result;
  }

  function renderSheet() {
    for (const body of [...table.tBodies]) body.remove();
    let row = 1;
    template.stages.forEach((stage, stageIndex) => {
      const body = document.createElement('tbody');
      body.dataset.runStage = stageIndex;
      body.append(headingRow('estimate-stage-heading', ++row, `Этап · ${stage.title}`));
      stage.groups.forEach((group, groupIndex) => {
        body.append(headingRow('estimate-group-heading', ++row, group.type === 'work' ? 'Работы' : 'Материалы'));
        group.items.forEach((item, position) => body.append(itemRow(item, ++row, position, group.type)));
        const total = totalRow('estimate-group-total', ++row, '', 'runGroupTotal', `${stageIndex}:${groupIndex}`);
        const actions = document.createElement('div');
        actions.className = 'estimate-run-group-actions';
        const add = document.createElement('button');
        add.type = 'button';
        add.className = 'btn btn-outline';
        add.dataset.runAddItem = '';
        add.dataset.stageIndex = stageIndex;
        add.dataset.groupIndex = groupIndex;
        add.textContent = 'Добавить позицию';
        const label = document.createElement('span');
        label.textContent = 'Итого по подблоку';
        actions.append(add, label);
        total.cells[1].append(actions);
        body.append(total);
      });
      const divider = document.createElement('tr');
      divider.className = 'estimate-run-divider';
      divider.setAttribute('aria-hidden', 'true');
      const empty = textCell('td', '');
      empty.colSpan = 7;
      divider.append(indexCell(++row), empty);
      body.append(divider, totalRow('estimate-stage-total', ++row, 'Итого по этапу', 'runStageTotal', String(stageIndex)));
      table.insertBefore(body, table.tFoot);
    });
    for (const index of table.tFoot.querySelectorAll('.estimate-row-index')) index.textContent = ++row;
    updateCalculation();
  }

  function finishEditor(commit, focus = false) {
    if (!activeEditor) return;
    const { cell, input, item, field } = activeEditor;
    activeEditor = null;
    if (commit) {
      const value = input.value.trim();
      item.formulas ||= {};
      if (value.startsWith('=')) {
        item.formulas[field] = value;
        setBaseCell(item, field, false);
        setEntry(item, field, '');
      } else {
        delete item.formulas[field];
        setBaseCell(item, field, true);
        setEntry(item, field, value);
      }
    }
    const replacement = numericCell(item, field, Number(cell.dataset.runRow));
    cell.replaceWith(replacement);
    updateCalculation();
    if (focus) (replacement.querySelector('input') || replacement).focus();
  }

  function openEditor(cell) {
    if (saving || activeEditor?.cell === cell) return;
    finishEditor(true);
    const item = worksheet.get(Number(cell.dataset.runRow))?.item;
    if (!item) return;
    const field = cell.dataset.runCell;
    const formula = !isBaseCell(item, field) && item.formulas?.[field];
    const entered = entriesByItem.get(item)?.[field];
    const value = formula || entered || (field === 'amount' ? `=D${cell.dataset.runRow}*E${cell.dataset.runRow}` : '');
    const input = document.createElement('input');
    input.type = 'text';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.dataset.runCellEditor = '';
    input.value = value;
    input.setAttribute('aria-label', `Значение или формула ${cell.dataset.runAddress}`);
    activeEditor = { cell, input, item, field };
    cell.classList.add('estimate-cell-input', 'estimate-run-editing');
    cell.replaceChildren(input);
    input.addEventListener('blur', () => { if (activeEditor?.input === input) finishEditor(true); });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        finishEditor(event.key === 'Enter', true);
      }
    });
    input.focus();
    input.select();
  }

  function canChangeRows(deletedItem) {
    for (const [row, { item }] of worksheet) {
      if (item === deletedItem) continue;
      for (const [field, formula] of Object.entries(item.formulas || {})) {
        if (typeof formula !== 'string') continue;
        for (const match of formula.matchAll(cellReference)) {
          const target = worksheet.get(Number(match[2]))?.item;
          if (!target) {
            showSaveError(`Ячейка ${columns[field]}${row} ссылается на ${match[0].toUpperCase()} вне строк позиций. Исправьте формулу перед изменением строк.`);
            return false;
          }
          if (target === deletedItem) {
            showSaveError(`Нельзя удалить позицию: ячейка ${columns[field]}${row} ссылается на ${match[0].toUpperCase()}. Сначала измените формулу.`);
            return false;
          }
        }
      }
    }
    return true;
  }

  function reindexRows(previous) {
    worksheet = getWorksheetRows(template);
    const nextRows = new Map([...worksheet].map(([row, { item }]) => [item, row]));
    for (const { item } of worksheet.values()) {
      for (const [field, formula] of Object.entries(item.formulas || {})) {
        if (typeof formula === 'string') item.formulas[field] = formula.replace(cellReference, (reference, letter, row) => {
          const target = previous.get(Number(row))?.item;
          return target && nextRows.has(target) ? letter.toUpperCase() + nextRows.get(target) : reference;
        });
      }
    }
    renderSheet();
  }

  form.addEventListener('input', (event) => {
    if (saving || !event.target.matches('[data-run-entry]')) return;
    const input = event.target;
    const item = worksheet.get(Number(input.dataset.runRow))?.item;
    if (!item) return;
    setEntry(item, input.dataset.runEntry, input.value);
    updateCalculation();
  });

  form.addEventListener('change', (event) => {
    const select = event.target;
    if (saving || !select.matches('[data-run-catalog]')) return;
    finishEditor(true);
    const row = select.closest('[data-run-item]');
    const position = worksheet.get(Number(row.dataset.runRow));
    const entry = catalogById.get(select.value);
    if (!entry || entry.archived || entry.type !== row.dataset.type) return;
    const item = position.item;
    item.catalogId = String(entry.id);
    item.unitId = String(entry.unitId);
    item.title = entry.title;
    item.unit = unitsById.get(String(entry.unitId))?.value || '';
    row.querySelector('[data-run-unit]').value = item.unit;
    select.selectedOptions[0].textContent = catalogLabel(entry);
    select.title = select.selectedOptions[0]?.textContent || '';
    const price = entry.price == null ? '' : String(entry.price).trim();
    item.formulas ||= {};
    delete item.formulas.price;
    setBaseCell(item, 'price', true);
    setEntry(item, 'price', price);
    for (const field of fields) {
      const cell = row.querySelector(`[data-run-cell="${field}"]`);
      cell.replaceWith(numericCell(item, field, Number(row.dataset.runRow)));
    }
    row.querySelector('[data-run-delete-item]').setAttribute('aria-label', `Удалить позицию: ${item.title}`);
    updateCalculation();
  });

  form.addEventListener('dblclick', (event) => {
    const cell = event.target.closest('[data-run-cell]');
    if (cell) {
      event.preventDefault();
      openEditor(cell);
    }
  });

  form.addEventListener('keydown', (event) => {
    if (event.target.matches('[data-run-result]') && (event.key === 'Enter' || event.key === 'F2')) {
      event.preventDefault();
      openEditor(event.target);
    } else if (event.target.matches('[data-run-entry]') && event.key === 'F2') {
      event.preventDefault();
      openEditor(event.target.closest('[data-run-cell]'));
    }
  });

  form.addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button || saving) return;
    if (button.hasAttribute('data-run-add-item')) {
      finishEditor(true);
      saveError.hidden = true;
      if (!canChangeRows()) return;
      const previous = worksheet;
      const group = template.stages[Number(button.dataset.stageIndex)].groups[Number(button.dataset.groupIndex)];
      const item = { title: '', unit: '', baseCells: ['price', 'quantity'], formulas: {} };
      group.items.push(item);
      entriesByItem.set(item, {});
      reindexRows(previous);
      const row = [...worksheet].find(([, position]) => position.item === item)[0];
      form.querySelector(`[data-run-item][data-run-row="${row}"] [data-run-catalog]`).focus();
    } else if (button.hasAttribute('data-run-delete-item')) {
      finishEditor(true);
      saveError.hidden = true;
      const position = worksheet.get(Number(button.closest('[data-run-item]').dataset.runRow));
      if (!canChangeRows(position.item)) return;
      const previous = worksheet;
      const group = template.stages[position.stageIndex].groups[position.groupIndex];
      group.items.splice(group.items.indexOf(position.item), 1);
      entriesByItem.delete(position.item);
      reindexRows(previous);
      form.querySelector(`[data-run-add-item][data-stage-index="${position.stageIndex}"][data-group-index="${position.groupIndex}"]`).focus();
    }
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (saving) return;
    finishEditor(true);
    saveError.hidden = true;
    if (!form.reportValidity()) return;
    if (!updateCalculation()) {
      calculationError.focus();
      return;
    }
    const values = { title: title.value.trim(), entries: readEntries(), sheet: { stages: template.stages } };
    if (runId) values.revision = revision;
    else {
      values.templateId = template.id;
      values.templateRevision = template.revision;
    }
    const controls = [...form.querySelectorAll('input:not(:disabled), select:not(:disabled), button:not(:disabled)')];
    saving = true;
    controls.forEach((control) => { control.disabled = true; });
    try {
      const response = await fetch(form.action, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(values),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result.url) throw new Error(result.error || 'Не удалось сохранить смету.');
      window.location.assign(result.url);
    } catch (error) {
      showSaveError(error.message);
      saving = false;
      controls.forEach((control) => { control.disabled = false; });
    }
  });

  for (const row of form.querySelectorAll('[data-run-item]')) {
    const { item } = worksheet.get(Number(row.dataset.runRow));
    fillCatalogSelect(row.querySelector('[data-run-catalog]'), item, row.dataset.type);
  }
  updateCalculation();
})();
