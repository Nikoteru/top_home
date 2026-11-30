document.addEventListener('DOMContentLoaded', () => {
  const status = document.querySelector('[data-copy-status]');
  let statusTimer;
  document.querySelectorAll('[data-copy-value]').forEach((button) => {
    button.addEventListener('click', async () => {
      const text = button.dataset.copyValue;
      try {
        if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
        else {
          const field = document.createElement('textarea');
          field.value = text;
          field.style.position = 'fixed';
          field.style.opacity = '0';
          document.body.append(field);
          field.select();
          const copied = document.execCommand('copy');
          field.remove();
          button.focus();
          if (!copied) throw new Error('Copy unavailable');
        }
        status.textContent = 'Скопировано в буфер обмена';
      } catch {
        status.textContent = 'Не удалось скопировать. Выделите и скопируйте текст вручную.';
      }
      clearTimeout(statusTimer);
      statusTimer = setTimeout(() => { status.textContent = ''; }, 5000);
    });
  });
});
