(() => {
  const initialize = () => {
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const dialog = document.querySelector('dialog[data-fullsize-lightbox]');
    const lightboxImage = dialog?.querySelector('[data-lightbox-image]');
    const lightboxStatus = dialog?.querySelector('[data-lightbox-status]');
    const lightboxPrevious = dialog?.querySelector('[data-lightbox-prev]');
    const lightboxNext = dialog?.querySelector('[data-lightbox-next]');
    let activeLightbox = null;
    let backdropPressed = false;

    const localImage = (image) => {
      const source = image?.currentSrc || image?.getAttribute('src');
      if (!source) return null;
      try {
        const url = new URL(source, document.baseURI);
        return url.origin === window.location.origin && /^\/(?:images|uploads)\//.test(url.pathname) ? url.href : null;
      } catch {
        return null;
      }
    };

    const showLightboxPhoto = (index) => {
      if (!activeLightbox || !lightboxImage) return;
      const { photos } = activeLightbox;
      if (!photos.length) return;
      activeLightbox.index = (index + photos.length) % photos.length;
      const photo = photos[activeLightbox.index];
      lightboxImage.alt = photo.alt || photo.label || `Изображение ${activeLightbox.index + 1}`;
      if (lightboxImage.getAttribute('src') !== photo.src) lightboxImage.src = photo.src;
      if (lightboxStatus) {
        lightboxStatus.textContent = `${activeLightbox.index + 1} / ${photos.length}${photo.label ? ' · ' + photo.label : ''}`;
      }
      if (lightboxPrevious) lightboxPrevious.disabled = photos.length < 2;
      if (lightboxNext) lightboxNext.disabled = photos.length < 2;
    };

    const openLightbox = (photos, index) => {
      if (!dialog?.isConnected || !lightboxImage || typeof dialog.showModal !== 'function' || !photos[index]) return;
      activeLightbox = { photos, index, trigger: photos[index].button };
      showLightboxPhoto(index);
      if (!dialog.open) {
        try {
          dialog.showModal();
        } catch {
          activeLightbox = null;
          lightboxImage.removeAttribute('src');
        }
      }
    };

    if (dialog) {
      dialog.querySelector('[data-lightbox-close]')?.addEventListener('click', () => {
        if (dialog.open) dialog.close();
      });
      lightboxPrevious?.addEventListener('click', () => {
        if (activeLightbox) showLightboxPhoto(activeLightbox.index - 1);
      });
      lightboxNext?.addEventListener('click', () => {
        if (activeLightbox) showLightboxPhoto(activeLightbox.index + 1);
      });
      dialog.addEventListener('keydown', (event) => {
        if (!dialog.open || !activeLightbox || event.altKey || event.ctrlKey || event.metaKey) return;
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        showLightboxPhoto(activeLightbox.index + (event.key === 'ArrowLeft' ? -1 : 1));
      });
      const outsideDialog = (event) => {
        const box = dialog.getBoundingClientRect();
        return event.target === dialog && (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom);
      };
      dialog.addEventListener('pointerdown', (event) => { backdropPressed = outsideDialog(event); });
      dialog.addEventListener('click', (event) => {
        if (backdropPressed && outsideDialog(event) && dialog.open) dialog.close();
        backdropPressed = false;
      });
      // Native Escape handling also reaches this event and restores the opener.
      dialog.addEventListener('close', () => {
        const trigger = activeLightbox?.trigger;
        activeLightbox = null;
        backdropPressed = false;
        lightboxImage?.removeAttribute('src');
        if (lightboxImage) lightboxImage.alt = '';
        if (trigger?.isConnected) trigger.focus({ preventScroll: true });
      });
    }

    document.querySelectorAll('[data-fullsize-gallery]').forEach((root) => {
      const track = root.querySelector('[data-fullsize-track]');
      if (!track) return;
      const photos = Array.from(track.querySelectorAll('[data-fullsize-photo]')).flatMap((button) => {
        if (button.closest('[data-fullsize-gallery]') !== root) return [];
        const image = button.querySelector('img');
        const src = localImage(image);
        return src ? [{ button, src, alt: image.alt, label: button.dataset.photoLabel || image.dataset.photoLabel || '' }] : [];
      });
      const previous = root.querySelector('[data-gallery-prev]');
      const next = root.querySelector('[data-gallery-next]');
      const status = root.querySelector('[data-gallery-status]');
      let activeIndex = 0;
      let updateFrame = 0;

      const alignmentOffset = (button) => {
        const box = track.getBoundingClientRect();
        const start = box.left + track.clientLeft;
        const photoBox = button.getBoundingClientRect();
        const snap = getComputedStyle(button).scrollSnapAlign.split(/\s+/);
        const horizontalSnap = snap[1] || snap[0];
        if (horizontalSnap === 'center') return photoBox.left + photoBox.width / 2 - start - track.clientWidth / 2;
        if (horizontalSnap === 'end') return photoBox.right - start - track.clientWidth;
        return photoBox.left - start;
      };
      const updateGallery = () => {
        if (photos.length) {
          let closest = Infinity;
          photos.forEach(({ button }, index) => {
            const distance = Math.abs(alignmentOffset(button));
            if (distance < closest) {
              closest = distance;
              activeIndex = index;
            }
          });
        }
        const maxScroll = Math.max(0, track.scrollWidth - track.clientWidth);
        if (previous) previous.disabled = !photos.length || track.scrollLeft <= 1;
        if (next) next.disabled = !photos.length || track.scrollLeft >= maxScroll - 1;
        if (status) {
          const text = photos.length ? `${activeIndex + 1} / ${photos.length}` : '0 / 0';
          if (status.textContent !== text) status.textContent = text;
        }
      };
      const scheduleUpdate = () => {
        if (updateFrame) return;
        updateFrame = window.requestAnimationFrame(() => {
          updateFrame = 0;
          updateGallery();
        });
      };
      const moveGallery = (direction) => {
        if (!photos.length) return;
        updateGallery();
        const index = Math.max(0, Math.min(photos.length - 1, activeIndex + direction));
        const maxScroll = Math.max(0, track.scrollWidth - track.clientWidth);
        const destination = Math.max(0, Math.min(maxScroll, track.scrollLeft + alignmentOffset(photos[index].button)));
        track.scrollTo({ left: destination, behavior: reducedMotion.matches ? 'instant' : 'smooth' });
      };

      previous?.addEventListener('click', () => moveGallery(-1));
      next?.addEventListener('click', () => moveGallery(1));
      photos.forEach((photo, index) => photo.button.addEventListener('click', () => openLightbox(photos, index)));
      track.addEventListener('scroll', scheduleUpdate, { passive: true });
      window.addEventListener('resize', scheduleUpdate, { passive: true });
      if (typeof ResizeObserver === 'function') {
        const observer = new ResizeObserver(scheduleUpdate);
        observer.observe(track);
        photos.forEach(({ button }) => observer.observe(button));
      }
      updateGallery();
    });
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initialize, { once: true });
  else initialize();
})();
