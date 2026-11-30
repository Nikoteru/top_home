document.addEventListener('DOMContentLoaded', () => {
  const menus = Array.from(document.querySelectorAll('[data-navigation-menu]'));
  const mobileMenu = document.querySelector('.mobile-nav');
  const canHover = window.matchMedia('(hover: hover) and (pointer: fine)');

  document.querySelectorAll('[data-services-menu]').forEach((menu) => {
    const groups = Array.from(menu.querySelectorAll('[data-service-group]'));
    const setExpanded = (group, expanded) => {
      const toggle = group.querySelector('[data-services-toggle]');
      const children = document.getElementById(toggle.getAttribute('aria-controls'));
      toggle.setAttribute('aria-expanded', String(expanded));
      children.hidden = !expanded;
      group.classList.toggle('is-expanded', expanded);
    };
    groups.forEach((group) => {
      const toggle = group.querySelector('[data-services-toggle]');
      toggle.addEventListener('click', () => {
        const expanded = toggle.getAttribute('aria-expanded') !== 'true';
        groups.forEach((other) => setExpanded(other, other === group && expanded));
      });
    });
  });

  menus.forEach((menu) => {
    let leaveTimer;
    menu.addEventListener('mouseenter', () => {
      if (!canHover.matches) return;
      clearTimeout(leaveTimer);
      menu.open = true;
    });
    menu.addEventListener('mouseleave', () => {
      if (!canHover.matches) return;
      leaveTimer = setTimeout(() => {
        if (!menu.contains(document.activeElement)) menu.open = false;
      }, 160);
    });
    menu.addEventListener('focusin', () => clearTimeout(leaveTimer));
    menu.addEventListener('focusout', () => {
      setTimeout(() => {
        if (!menu.contains(document.activeElement)) menu.open = false;
      }, 0);
    });
    menu.addEventListener('toggle', () => {
      if (menu.open) menus.forEach((other) => { if (other !== menu) other.open = false; });
    });
  });

  document.addEventListener('pointerdown', (event) => {
    menus.forEach((menu) => { if (!menu.contains(event.target)) menu.open = false; });
    if (mobileMenu && !mobileMenu.contains(event.target)) mobileMenu.open = false;
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    const open = menus.find((menu) => menu.open);
    const target = open || (mobileMenu?.open && mobileMenu);
    if (!target) return;
    target.open = false;
    target.querySelector('summary').focus();
    event.preventDefault();
  });
  mobileMenu?.addEventListener('toggle', () => {
    if (!mobileMenu.open) menus.filter((menu) => mobileMenu.contains(menu)).forEach((menu) => { menu.open = false; });
  });
  window.matchMedia('(max-width: 860px)').addEventListener('change', () => {
    menus.forEach((menu) => { menu.open = false; });
    if (mobileMenu) mobileMenu.open = false;
  });
});
