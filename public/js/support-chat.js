(function () {
  'use strict';

  const embeddingFrame = window.frameElement;
  if (embeddingFrame && embeddingFrame.classList.contains('admin-public-preview__frame')) return;
  if (document.getElementById('support-chat')) return;

  const API = '/api/support-chat';
  const state = {
    open: false,
    ready: false,
    conversation: null,
    nameRequired: true,
    pendingName: '',
    csrfToken: '',
    messages: new Map(),
    latestSequence: 0,
    pollSequence: 0,
    readSequence: 0,
    unreadCount: 0,
    hasOlder: false,
    sending: false,
    sendRevision: 0,
    pendingMessage: null,
    polling: false,
    loadingOlder: false,
    reading: false,
    timer: null,
    bootstrapPromise: null,
    bootstrapController: null,
    returnFocus: null,
    readControllers: new Set()
  };

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function icon(kind) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', kind === 'close'
      ? 'M6 6l12 12M18 6L6 18'
      : 'M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.4 8.4 0 0 1 3.8-.9h.5a8.5 8.5 0 0 1 8 8v.5Z');
    svg.append(path);
    return svg;
  }

  const root = element('div', 'support-chat');
  root.id = 'support-chat';
  if (document.getElementById('support-chat-admin')) root.classList.add('support-chat--staff-inbox');
  const launcher = element('button', 'support-chat__launcher');
  launcher.type = 'button';
  launcher.setAttribute('aria-expanded', 'false');
  launcher.setAttribute('aria-controls', 'support-chat-panel');
  launcher.setAttribute('aria-haspopup', 'dialog');
  launcher.append(icon('chat'), element('span', 'support-chat__launcher-label', 'Чат с нами'));
  const badge = element('span', 'support-chat__badge');
  badge.hidden = true;
  badge.setAttribute('aria-hidden', 'true');
  launcher.append(badge);

  const panel = element('section', 'support-chat__panel');
  panel.id = 'support-chat-panel';
  panel.hidden = true;
  panel.tabIndex = -1;
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-labelledby', 'support-chat-title');
  const header = element('div', 'support-chat__header');
  const heading = element('div');
  const title = element('h2', 'support-chat__title', 'Чат с командой');
  title.id = 'support-chat-title';
  heading.append(title, element('p', 'support-chat__subtitle', 'Задайте вопрос — ответ появится здесь.'));
  const closeButton = element('button', 'support-chat__close');
  closeButton.type = 'button';
  closeButton.setAttribute('aria-label', 'Закрыть чат');
  closeButton.append(icon('close'));
  header.append(heading, closeButton);

  const notice = element('div', 'support-chat__notice');
  notice.hidden = true;
  notice.setAttribute('role', 'status');
  const noticeText = element('span');
  const retryLoad = element('button', 'support-chat__retry', 'Повторить загрузку');
  retryLoad.type = 'button';
  retryLoad.hidden = true;
  notice.append(noticeText, retryLoad);

  const history = element('div', 'support-chat__history');
  history.tabIndex = 0;
  history.setAttribute('aria-label', 'История переписки');
  const olderButton = element('button', 'support-chat__older', 'Предыдущие сообщения');
  olderButton.type = 'button';
  olderButton.hidden = true;
  const empty = element('p', 'support-chat__empty', 'Расскажите, чем можем помочь. Можно написать без регистрации.');
  const messages = element('ol', 'support-chat__messages');
  messages.setAttribute('role', 'log');
  messages.setAttribute('aria-label', 'Сообщения');
  messages.setAttribute('aria-live', 'polite');
  messages.setAttribute('aria-relevant', 'additions');
  history.append(olderButton, empty, messages);

  function field(parent, labelText, id, maxLength, autocomplete) {
    const label = element('label', 'support-chat__field');
    label.append(element('span', '', labelText));
    const input = element('input');
    input.id = id;
    input.name = id;
    input.type = 'text';
    input.maxLength = maxLength;
    input.autocomplete = autocomplete;
    label.append(input);
    parent.append(label);
    return input;
  }
  const nameForm = element('form', 'support-chat__name-form');
  nameForm.hidden = true;
  nameForm.noValidate = true;
  nameForm.setAttribute('aria-labelledby', 'support-chat-name-title');
  const nameTitle = element('h3', 'support-chat__name-title', 'Как к вам обращаться?');
  nameTitle.id = 'support-chat-name-title';
  nameForm.append(nameTitle);
  const nameInput = field(nameForm, 'Ваше имя', 'support-chat-name', 120, 'name');
  nameInput.required = true;
  nameInput.setAttribute('aria-describedby', 'support-chat-name-hint support-chat-name-error');
  const nameHint = element('p', 'support-chat__name-hint', 'Представьтесь, чтобы начать общение с командой.');
  nameHint.id = 'support-chat-name-hint';
  const nameError = element('p', 'support-chat__name-error');
  nameError.id = 'support-chat-name-error';
  nameError.hidden = true;
  nameError.setAttribute('role', 'alert');
  const startButton = element('button', 'support-chat__start', 'Начать чат');
  startButton.type = 'submit';
  nameForm.append(nameHint, nameError, startButton);

  const form = element('form', 'support-chat__form');
  form.hidden = true;
  const profile = element('details', 'support-chat__profile');
  profile.append(element('summary', '', 'Добавить контакт'));
  const profileFields = element('div', 'support-chat__profile-fields');
  const contactInput = field(profileFields, 'Телефон или почта (необязательно)', 'support-chat-contact', 254, 'off');
  profile.append(profileFields);

  const messageLabel = element('label', 'support-chat__message-label', 'Ваше сообщение');
  messageLabel.htmlFor = 'support-chat-message';
  const textarea = element('textarea', 'support-chat__input');
  textarea.id = 'support-chat-message';
  textarea.name = 'message';
  textarea.rows = 3;
  textarea.maxLength = 4000;
  textarea.required = true;
  textarea.placeholder = 'Напишите ваш вопрос…';
  textarea.setAttribute('aria-describedby', 'support-chat-hint support-chat-send-status');
  const footer = element('div', 'support-chat__form-footer');
  const hint = element('span', 'support-chat__hint', 'До 4 000 символов');
  hint.id = 'support-chat-hint';
  const sendButton = element('button', 'support-chat__send', 'Отправить');
  sendButton.type = 'submit';
  footer.append(hint, sendButton);
  const sendStatus = element('p', 'support-chat__send-status');
  sendStatus.id = 'support-chat-send-status';
  sendStatus.setAttribute('role', 'status');
  sendStatus.hidden = true;
  form.append(profile, messageLabel, textarea, footer, sendStatus);
  panel.append(header, notice, history, nameForm, form);
  root.append(panel, launcher);
  document.body.append(root);

  let dateFormat;
  try {
    dateFormat = new Intl.DateTimeFormat('ru-RU', {
      day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow'
    });
  } catch (_) {
    dateFormat = null;
  }

  function sequenceOf(message) {
    return Math.max(0, Number(message && message.sequence) || 0);
  }

  function atBottom() {
    return history.scrollHeight - history.scrollTop - history.clientHeight < 80;
  }

  function showNotice(text, retry) {
    noticeText.textContent = text || '';
    retryLoad.hidden = !retry;
    notice.hidden = !text;
  }

  function showSendStatus(text, error) {
    sendStatus.textContent = text || '';
    sendStatus.hidden = !text;
    sendStatus.classList.toggle('support-chat__send-status--error', Boolean(error));
  }

  function updateUnread() {
    badge.hidden = state.unreadCount < 1;
    badge.textContent = state.unreadCount > 99 ? '99+' : String(state.unreadCount);
    launcher.setAttribute('aria-label', (state.open ? 'Закрыть чат' : 'Открыть чат с командой')
      + (state.unreadCount ? '. Непрочитанных сообщений: ' + state.unreadCount : ''));
  }

  function updateForm() {
    const needsName = state.nameRequired && !state.pendingName;
    const composerHadFocus = form.contains(document.activeElement);
    nameForm.hidden = !state.ready || !needsName;
    form.hidden = !state.ready || needsName;
    history.hidden = !state.ready || (needsName && !state.messages.size);
    panel.classList.toggle('support-chat__panel--intro', state.ready && needsName && !state.messages.size);
    form.setAttribute('aria-busy', String(state.sending));
    sendButton.disabled = state.sending || !state.ready || needsName;
    sendButton.textContent = state.sending ? 'Отправляем…' : state.pendingMessage ? 'Повторить отправку' : 'Отправить';
    textarea.readOnly = Boolean(state.pendingMessage);
    textarea.disabled = !state.ready || needsName;
    contactInput.readOnly = Boolean(state.pendingMessage);
    profile.hidden = Boolean(state.conversation);
    hint.textContent = state.pendingMessage ? 'Текст сохранён для повтора' : 'До 4 000 символов';
    if (needsName && composerHadFocus) focusComposer();
  }

  function focusComposer() {
    if (!state.open || document.visibilityState === 'hidden') return;
    if (!state.ready) panel.focus();
    else if (state.nameRequired && !state.pendingName) nameInput.focus();
    else textarea.focus();
  }

  function showNameError(text) {
    nameError.textContent = text || '';
    nameError.hidden = !text;
    nameInput.setAttribute('aria-invalid', String(Boolean(text)));
  }

  function acceptName(event) {
    event.preventDefault();
    const name = nameInput.value.trim();
    if (!name || name.length > 120 || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(nameInput.value)) {
      showNameError('Введите имя до 120 символов в одну строку.');
      nameInput.focus();
      return;
    }
    state.pendingName = name;
    nameInput.value = name;
    if (state.pendingMessage) state.pendingMessage.name = name;
    showNameError('');
    updateForm();
    focusComposer();
  }

  function messageNode(message) {
    const visitor = message.senderType === 'visitor';
    const item = element('li', 'support-chat__message support-chat__message--' + (visitor ? 'visitor' : 'staff'));
    item.dataset.sequence = String(sequenceOf(message));
    const metadata = element('div', 'support-chat__message-meta');
    metadata.append(element('span', 'support-chat__author', visitor ? 'Вы' : message.senderName || 'Команда'));
    const date = new Date(message.createdAt);
    if (!Number.isNaN(date.getTime()) && dateFormat) {
      const time = element('time', 'support-chat__time', dateFormat.format(date) + ' МСК');
      time.dateTime = date.toISOString();
      metadata.append(time);
    }
    item.append(metadata, element('p', 'support-chat__body', message.body || ''));
    return item;
  }

  function renderMessages(mode, newMessages) {
    const keepBottom = mode === 'initial' || atBottom();
    const previousHeight = history.scrollHeight;
    const previousTop = history.scrollTop;
    const historyTop = history.getBoundingClientRect().top;
    const anchor = mode === 'replace' && !keepBottom ? Array.from(messages.children).find(function (node) {
      return node.getBoundingClientRect().bottom >= historyTop;
    }) : null;
    const anchorSequence = anchor && anchor.dataset.sequence;
    const anchorOffset = anchor && anchor.getBoundingClientRect().top - historyTop;
    if (mode === 'older' || mode === 'initial' || mode === 'replace') messages.setAttribute('aria-live', 'off');
    if (mode === 'initial' || mode === 'replace') messages.replaceChildren();
    const fragment = document.createDocumentFragment();
    newMessages.sort(function (a, b) { return sequenceOf(a) - sequenceOf(b); }).forEach(function (message) {
      fragment.append(messageNode(message));
    });
    if (mode === 'older') messages.prepend(fragment);
    else messages.append(fragment);
    empty.hidden = state.messages.size > 0;
    olderButton.hidden = !state.hasOlder;
    if (olderButton.hidden && document.activeElement === olderButton) history.focus();
    if (mode === 'older') history.scrollTop = previousTop + history.scrollHeight - previousHeight;
    else if (keepBottom) history.scrollTop = history.scrollHeight;
    else if (anchorSequence) {
      const newAnchor = Array.from(messages.children).find(function (node) { return node.dataset.sequence === anchorSequence; });
      if (newAnchor) history.scrollTop += newAnchor.getBoundingClientRect().top - historyTop - anchorOffset;
    }
    if (mode === 'older' || mode === 'initial' || mode === 'replace') {
      window.setTimeout(function () { messages.setAttribute('aria-live', 'polite'); }, 100);
    }
    markRead();
  }

  function applyResponse(data, mode) {
    const conversation = data.conversation || null;
    const changedConversation = conversation && state.conversation && String(conversation.id) !== String(state.conversation.id);
    if (changedConversation || (!conversation && state.conversation && mode !== 'send')) {
      state.pendingName = '';
      state.messages.clear();
      state.latestSequence = 0;
      state.pollSequence = 0;
      state.readSequence = 0;
      state.unreadCount = 0;
      state.hasOlder = false;
      messages.replaceChildren();
      mode = 'initial';
    }
    if (conversation && !state.conversation && mode === 'poll') mode = 'initial';
    if (conversation || mode === 'initial') state.conversation = conversation;
    if (typeof data.nameRequired === 'boolean') state.nameRequired = data.nameRequired;
    else if (conversation && typeof conversation.visitorNameProvided === 'boolean') state.nameRequired = !conversation.visitorNameProvided;
    if (typeof data.csrfToken === 'string') state.csrfToken = data.csrfToken;
    if (mode === 'initial') {
      state.messages.clear();
      state.latestSequence = 0;
      state.pollSequence = 0;
    }
    const incoming = Array.isArray(data.messages) ? data.messages : data.message ? [data.message] : [];
    const added = [];
    incoming.forEach(function (message) {
      const sequence = sequenceOf(message);
      if (!sequence || state.messages.has(sequence)) return;
      state.messages.set(sequence, message);
      state.latestSequence = Math.max(state.latestSequence, sequence);
      added.push(message);
    });
    const loadedSequence = incoming.reduce(function (latest, message) { return Math.max(latest, sequenceOf(message)); }, 0);
    if (mode === 'initial' || mode === 'poll') state.pollSequence = Math.max(state.pollSequence, Number(data.latestSequence) || loadedSequence);
    else if (mode === 'send' && loadedSequence === state.pollSequence + 1) state.pollSequence = loadedSequence;
    if (mode === 'initial' || mode === 'older') state.hasOlder = Boolean(data.hasOlder);
    if (conversation) {
      updateReadState(conversation);
    }
    // History requests can overlap an acknowledged send. Rebuild once in that case
    // so the display always follows the server's sequence, without duplicate rows.
    if (mode === 'initial') renderMessages(mode, Array.from(state.messages.values()));
    else if (mode === 'older' || !added.length || !messages.lastElementChild
      || added.every(function (message) { return sequenceOf(message) > Number(messages.lastElementChild.dataset.sequence); })) {
      renderMessages(mode, added);
    } else {
      renderMessages('replace', Array.from(state.messages.values()));
    }
    updateUnread();
    updateForm();
  }

  function updateReadState(conversation) {
    const serverRead = Number(conversation.visitorReadSequence) || 0;
    const previousRead = state.readSequence;
    state.readSequence = Math.max(previousRead, serverRead);
    const latest = Math.max(state.latestSequence, Number(conversation.latestSequence) || 0);
    if (latest <= state.readSequence) state.unreadCount = 0;
    else if (serverRead >= previousRead) state.unreadCount = Math.max(0, Number(conversation.visitorUnreadCount) || 0);
    // An older poll response must not restore a badge that was just cleared.
    else state.unreadCount = Math.max(state.unreadCount, Array.from(state.messages.values()).filter(function (message) {
      return message.senderType === 'staff' && sequenceOf(message) > state.readSequence;
    }).length);
  }

  async function request(path, options) {
    const settings = options || {};
    const controller = new AbortController();
    const externalSignal = settings.signal;
    const abort = function () { controller.abort(); };
    if (externalSignal) {
      if (externalSignal.aborted) abort();
      else externalSignal.addEventListener('abort', abort, { once: true });
    }
    let timedOut = false;
    const timeout = window.setTimeout(function () { timedOut = true; controller.abort(); }, 18000);
    try {
      const response = await fetch(API + path, {
        method: settings.body ? 'POST' : 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: settings.body ? { Accept: 'application/json', 'Content-Type': 'application/json' } : { Accept: 'application/json' },
        body: settings.body ? JSON.stringify(settings.body) : undefined,
        signal: controller.signal
      });
      const data = await response.json().catch(function () { return {}; });
      if (!response.ok) {
        const error = new Error(typeof data.error === 'string' ? data.error : 'Не удалось выполнить запрос.');
        error.status = response.status;
        error.code = data.code;
        error.retryAfter = Number(data.retryAfter) || Number(response.headers.get('Retry-After')) || 0;
        throw error;
      }
      return data;
    } catch (error) {
      if (timedOut) throw new Error('Время ожидания истекло.');
      throw error;
    } finally {
      window.clearTimeout(timeout);
      if (externalSignal) externalSignal.removeEventListener('abort', abort);
    }
  }

  function readController() {
    const controller = new AbortController();
    state.readControllers.add(controller);
    return controller;
  }

  function stopReads() {
    window.clearTimeout(state.timer);
    state.timer = null;
    state.readControllers.forEach(function (controller) { controller.abort(); });
    state.readControllers.clear();
  }

  function schedulePoll(delay) {
    window.clearTimeout(state.timer);
    if (!state.ready || document.visibilityState === 'hidden') return;
    state.timer = window.setTimeout(poll, typeof delay === 'number' ? delay : state.open ? 5000 : 15000);
  }

  async function bootstrap() {
    if (state.bootstrapPromise) {
      if (state.bootstrapController && state.bootstrapController.signal.aborted) return state.bootstrapPromise.then(bootstrap);
      return state.bootstrapPromise;
    }
    const controller = readController();
    state.bootstrapController = controller;
    if (state.open) showNotice('Загружаем переписку…', false);
    state.bootstrapPromise = (async function () {
      const revision = state.sendRevision;
      try {
        const data = await request('', { signal: controller.signal });
        if (revision !== state.sendRevision) return true;
        state.ready = true;
        applyResponse(data, 'initial');
        showNotice('', false);
        if (document.activeElement === panel || notice.contains(document.activeElement)) focusComposer();
        return true;
      } catch (error) {
        if (error.name !== 'AbortError' && state.open) {
          showNotice('Не удалось загрузить чат. Проверьте соединение и повторите загрузку.', true);
        }
        return false;
      } finally {
        state.readControllers.delete(controller);
        state.bootstrapPromise = null;
        state.bootstrapController = null;
        schedulePoll();
      }
    })();
    return state.bootstrapPromise;
  }

  async function poll() {
    window.clearTimeout(state.timer);
    if (state.polling || !state.ready || document.visibilityState === 'hidden') return;
    // A visitor who has not sent a message has no conversation to poll.
    if (!state.conversation && !state.open) { schedulePoll(); return; }
    state.polling = true;
    let nextDelay;
    const revision = state.sendRevision;
    const controller = readController();
    try {
      const initial = state.pollSequence === 0;
      const data = await request('/messages?after=' + state.pollSequence, { signal: controller.signal });
      // A history snapshot taken before an acknowledged send may still describe
      // an anonymous visitor. Refresh it without replacing the saved conversation.
      if (revision !== state.sendRevision) { nextDelay = 0; return; }
      applyResponse(data, initial ? 'initial' : 'poll');
      showNotice('', false);
      if (data.hasMore && state.open) nextDelay = 0;
    } catch (error) {
      if (error.status === 403) state.ready = false;
      if (error.name !== 'AbortError' && state.open) {
        showNotice('Не удалось обновить чат. Повторите загрузку, чтобы увидеть новые ответы.', true);
      }
    } finally {
      state.polling = false;
      state.readControllers.delete(controller);
      updateForm();
      schedulePoll(nextDelay);
    }
  }

  async function markRead() {
    if (!state.open || !state.ready || !state.conversation || !state.csrfToken
      || document.visibilityState === 'hidden' || state.reading || !atBottom()) return;
    const throughSequence = state.pollSequence;
    if (!throughSequence || throughSequence <= state.readSequence) return;
    state.reading = true;
    const revision = state.sendRevision;
    let acknowledged = false;
    try {
      const data = await request('/read', { body: { throughSequence: throughSequence, csrfToken: state.csrfToken } });
      state.readSequence = Math.max(state.readSequence, throughSequence);
      if (data.conversation && revision === state.sendRevision) {
        state.conversation = data.conversation;
        updateReadState(data.conversation);
      } else if (Number(state.conversation.latestSequence) <= throughSequence) state.unreadCount = 0;
      updateUnread();
      acknowledged = true;
    } catch (_) {
      // The next successful refresh or scroll retries the read acknowledgement.
    } finally {
      state.reading = false;
      if (acknowledged && state.pollSequence > state.readSequence) window.setTimeout(markRead, 0);
    }
  }

  async function loadOlder() {
    if (state.loadingOlder || !state.hasOlder || !state.messages.size) return;
    state.loadingOlder = true;
    olderButton.disabled = true;
    olderButton.textContent = 'Загружаем…';
    const revision = state.sendRevision;
    const controller = readController();
    try {
      const before = Math.min.apply(null, Array.from(state.messages.keys()));
      const data = await request('/messages?before=' + before, { signal: controller.signal });
      if (revision !== state.sendRevision) return;
      applyResponse(data, 'older');
      showNotice('', false);
    } catch (error) {
      if (error.name !== 'AbortError') showNotice('Не удалось загрузить предыдущие сообщения. Попробуйте ещё раз.', false);
    } finally {
      state.loadingOlder = false;
      state.readControllers.delete(controller);
      olderButton.disabled = false;
      olderButton.textContent = 'Предыдущие сообщения';
    }
  }

  function messageId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    const bytes = new Uint8Array(16);
    window.crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const hex = Array.from(bytes, function (byte) { return byte.toString(16).padStart(2, '0'); }).join('');
    return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
  }

  async function send(event) {
    event.preventDefault();
    if (state.sending) return;
    if (!state.pendingMessage && !textarea.value.trim()) {
      showSendStatus('Напишите сообщение перед отправкой.', true);
      textarea.focus();
      return;
    }
    state.sending = true;
    showSendStatus('', false);
    updateForm();
    try {
      if (!state.ready && !(await bootstrap())) {
        showSendStatus('Сообщение осталось в поле. Загрузите чат и повторите отправку.', true);
        return;
      }
      if (state.nameRequired && !state.pendingName) {
        showNameError('Введите имя, чтобы начать чат.');
        updateForm();
        focusComposer();
        return;
      }
      if (!state.pendingMessage) {
        state.pendingMessage = {
          body: textarea.value.trim(), clientMessageId: messageId()
        };
        if (state.nameRequired) state.pendingMessage.name = state.pendingName;
        if (!state.conversation) state.pendingMessage.contact = contactInput.value.trim();
        updateForm();
      }
      const data = await request('/messages', { body: Object.assign({}, state.pendingMessage, { csrfToken: state.csrfToken }) });
      state.sendRevision += 1;
      state.pendingMessage = null;
      textarea.value = '';
      applyResponse(data, 'send');
      showSendStatus('Сообщение отправлено.', false);
      if (state.open && document.visibilityState !== 'hidden' && panel.contains(document.activeElement)) textarea.focus();
      schedulePoll();
    } catch (error) {
      if (error.status === 422 && error.code === 'NAME_REQUIRED') {
        state.sendRevision += 1;
        state.nameRequired = true;
        state.pendingName = '';
        if (state.pendingMessage) delete state.pendingMessage.name;
        showNameError(error.message || 'Введите имя, чтобы начать чат.');
        updateForm();
        focusComposer();
      } else if (error.status === 400 || error.status === 413 || error.status === 422) {
        state.pendingMessage = null;
        showSendStatus(error.message || 'Проверьте сообщение и повторите отправку.', true);
      } else if (error.status === 429) {
        const delay = error.retryAfter > 0 ? ' Через ' + Math.ceil(error.retryAfter) + ' сек. можно повторить отправку.' : ' Повторите отправку чуть позже.';
        showSendStatus('Слишком много сообщений.' + delay + ' Текст сохранён в поле.', true);
      } else if (error.status === 403) {
        state.ready = false;
        showNotice('Нужно обновить подключение к чату. Повторите загрузку — текст сообщения сохранён.', true);
      } else {
        showSendStatus('Не удалось подтвердить отправку. Проверьте соединение и нажмите «Повторить отправку» — дубль не появится.', true);
      }
    } finally {
      state.sending = false;
      updateForm();
    }
  }

  function close() {
    state.open = false;
    panel.hidden = true;
    launcher.setAttribute('aria-expanded', 'false');
    stopReads();
    schedulePoll();
    updateUnread();
    const target = state.returnFocus;
    if (target && target.isConnected && typeof target.focus === 'function') target.focus();
    else launcher.focus();
  }

  async function open() {
    state.returnFocus = launcher;
    state.open = true;
    panel.hidden = false;
    launcher.setAttribute('aria-expanded', 'true');
    updateUnread();
    focusComposer();
    history.scrollTop = history.scrollHeight;
    if (!state.ready) await bootstrap();
    else { poll(); markRead(); }
  }

  launcher.addEventListener('click', function () { if (state.open) close(); else open(); });
  closeButton.addEventListener('click', close);
  panel.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') { event.preventDefault(); close(); }
  });
  nameForm.addEventListener('submit', acceptName);
  nameInput.addEventListener('input', function () { showNameError(''); });
  form.addEventListener('submit', send);
  textarea.addEventListener('input', function () { if (!state.pendingMessage) showSendStatus('', false); });
  retryLoad.addEventListener('click', function () { if (state.ready && state.conversation) poll(); else bootstrap(); });
  olderButton.addEventListener('click', loadOlder);
  history.addEventListener('scroll', markRead, { passive: true });
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') stopReads();
    else if (state.open && !state.ready) bootstrap();
    else if (state.ready) poll();
  });
  window.addEventListener('online', function () {
    if (state.open && !state.ready) bootstrap();
    else if (state.ready) poll();
  });
  window.addEventListener('pagehide', stopReads);
  updateUnread();
  updateForm();
}());
