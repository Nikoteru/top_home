document.addEventListener('DOMContentLoaded', () => {
  document.querySelectorAll('[data-journey-tabs]').forEach((root) => {
    const belongsToRoot = (element) => element?.closest('[data-journey-tabs]') === root;
    const tablists = Array.from(root.querySelectorAll('[role="tablist"]'));
    if (root.matches('[role="tablist"]')) tablists.unshift(root);

    tablists.filter(belongsToRoot).forEach((tablist) => {
      const seenPanels = new Set();
      const records = Array.from(tablist.querySelectorAll('[role="tab"]')).flatMap((tab) => {
        if (!belongsToRoot(tab) || tab.closest('[role="tablist"]') !== tablist) return [];
        const panelId = tab.getAttribute('aria-controls');
        const panel = panelId ? document.getElementById(panelId) : null;
        if (!panel?.matches('[role="tabpanel"]') || !belongsToRoot(panel) || panel.contains(tablist) || seenPanels.has(panel)) return [];
        seenPanels.add(panel);
        return [{ tab, panel }];
      });
      if (!records.length) return;

      const disabled = ({ tab }) => tab.disabled || tab.getAttribute('aria-disabled') === 'true';
      const valid = ({ tab, panel }) => belongsToRoot(tab) && tab.closest('[role="tablist"]') === tablist &&
        belongsToRoot(panel) && panel.matches('[role="tabpanel"]') && !panel.contains(tablist) &&
        document.getElementById(tab.getAttribute('aria-controls')) === panel;

      // Reveal horizontal navigation without moving the document vertically.
      const revealTab = (tab) => {
        let container = tab.parentElement;
        while (container && root.contains(container)) {
          const overflow = getComputedStyle(container).overflowX;
          if (container.scrollWidth > container.clientWidth && /^(auto|scroll|overlay)$/.test(overflow)) {
            const box = container.getBoundingClientRect();
            const left = box.left + container.clientLeft;
            const right = left + container.clientWidth;
            const tabBox = tab.getBoundingClientRect();
            if (tabBox.left < left) container.scrollLeft += tabBox.left - left;
            else if (tabBox.right > right) container.scrollLeft += tabBox.right - right;
            break;
          }
          if (container === root) break;
          container = container.parentElement;
        }
      };

      const activate = (record, { focus = false, reveal = true } = {}) => {
        if (!valid(record) || disabled(record)) return;
        records.filter(valid).forEach(({ tab, panel }) => {
          const selected = tab === record.tab;
          tab.setAttribute('aria-selected', String(selected));
          tab.tabIndex = selected ? 0 : -1;
          panel.hidden = !selected;
        });
        if (focus) record.tab.focus({ preventScroll: true });
        if (reveal) revealTab(record.tab);
      };

      records.forEach((record) => {
        record.tab.addEventListener('click', () => activate(record));
        record.tab.addEventListener('keydown', (event) => {
          if (event.altKey || event.ctrlKey || event.metaKey) return;
          const available = records.filter((entry) => valid(entry) && !disabled(entry));
          const index = available.indexOf(record);
          if (index === -1) return;
          const vertical = tablist.getAttribute('aria-orientation') === 'vertical';
          let next;
          if (event.key === 'Home') next = available[0];
          else if (event.key === 'End') next = available[available.length - 1];
          else if (event.key === (vertical ? 'ArrowDown' : 'ArrowRight')) next = available[(index + 1) % available.length];
          else if (event.key === (vertical ? 'ArrowUp' : 'ArrowLeft')) next = available[(index - 1 + available.length) % available.length];
          if (!next) return;
          event.preventDefault();
          activate(next, { focus: true });
        });
      });

      const initial = records.find((record) => record.tab.getAttribute('aria-selected') === 'true' && !disabled(record)) ||
        records.find((record) => !disabled(record));
      if (initial) activate(initial, { reveal: false });
    });
  });
});
