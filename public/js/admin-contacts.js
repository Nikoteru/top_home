document.addEventListener('DOMContentLoaded', () => {
  const form = document.querySelector('[data-office-map-form]');
  if (!form) return;
  const preview = form.querySelector('[data-office-map-preview]');
  const mapLink = form.querySelector('[data-office-map-link]');
  const status = form.querySelector('[data-office-map-status]');
  const fields = ['address', 'latitude', 'longitude', 'mapZoom'];
  let previewTimer;

  const coordinate = (raw, min, max) => {
    const text = raw.trim();
    if (!/^[+-]?(?:\d+(?:[.,]\d*)?|[.,]\d+)(?:[eE][+-]?\d+)?$/.test(text)) return null;
    const value = Number(text.replace(',', '.'));
    return Number.isFinite(value) && value >= min && value <= max ? String(value) : null;
  };
  const updatePreview = () => {
    const values = Object.fromEntries(fields.map((field) => [field, form.elements.namedItem(field).value.trim()]));
    const latitude = coordinate(values.latitude, -90, 90);
    const longitude = coordinate(values.longitude, -180, 180);
    const coordinatesSet = Boolean(values.latitude || values.longitude);
    const coordinatesValid = latitude !== null && longitude !== null;
    const zoom = /^\d+$/.test(values.mapZoom) ? Number(values.mapZoom) : NaN;
    const zoomValid = Number.isInteger(zoom) && zoom >= 3 && zoom <= 20;
    const location = coordinatesValid ? `${latitude}, ${longitude}` : values.address;
    form.elements.namedItem('latitude').setCustomValidity(coordinatesSet && !coordinatesValid ? 'Укажите широту от −90 до 90 и долготу от −180 до 180.' : '');
    form.elements.namedItem('longitude').setCustomValidity(coordinatesSet && !coordinatesValid ? 'Необходимо указать обе координаты.' : '');
    if (!location || !zoomValid) {
      preview.hidden = true;
      preview.removeAttribute('src');
      mapLink.hidden = true;
      mapLink.removeAttribute('href');
      status.textContent = !zoomValid ? 'Укажите целый масштаб карты от 3 до 20.' : 'Укажите адрес или обе координаты, чтобы увидеть офис на карте.';
      return;
    }
    const mapUrl = new URL('https://www.google.com/maps');
    mapUrl.search = new URLSearchParams({ q: location, z: zoom, output: 'embed' }).toString();
    if (preview.getAttribute('src') !== mapUrl.href) preview.src = mapUrl.href;
    preview.hidden = false;
    const linkUrl = new URL('https://www.google.com/maps/search/');
    linkUrl.search = new URLSearchParams({ api: 1, query: location }).toString();
    mapLink.href = linkUrl.href;
    mapLink.hidden = false;
    status.textContent = coordinatesSet && !coordinatesValid
      ? 'Проверьте обе координаты. Пока показана карта по адресу офиса.'
      : coordinatesValid ? `Отметка на карте: ${latitude}, ${longitude}.` : 'Показана карта по адресу офиса.';
  };

  form.querySelectorAll('[data-office-location]').forEach((input) => {
    input.addEventListener('input', () => {
      clearTimeout(previewTimer);
      form.elements.namedItem('latitude').setCustomValidity('');
      form.elements.namedItem('longitude').setCustomValidity('');
      previewTimer = setTimeout(updatePreview, 450);
    });
    input.addEventListener('change', () => {
      clearTimeout(previewTimer);
      updatePreview();
    });
  });
  form.addEventListener('submit', (event) => {
    clearTimeout(previewTimer);
    updatePreview();
    if (!form.checkValidity()) {
      event.preventDefault();
      form.reportValidity();
    }
  });
  updatePreview();
});
