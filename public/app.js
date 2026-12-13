const $ = (id) => document.getElementById(id);
const show = (id, visible = true) => { $(id).hidden = !visible; };
const editor = $('editor');
const confirmation = $('confirm-delete');
const form = $('pet-form');
const shareDialog = $('share-dialog');
let sharingPet;
let shareBusy = false;
let pets = [];
let editing;
let deleting;
let photo = '';
let photoRevision = 0;

const loading = $('loading-screen');
let pendingLoads = 0;
let loadingTimer;
let navigating = false;

function revealLoading() {
  show('loading-screen');
  if (loading.showPopover && !loading.matches(':popover-open')) loading.showPopover();
}

function clearLoading() {
  clearTimeout(loadingTimer);
  if (loading.hidePopover && loading.matches(':popover-open')) loading.hidePopover();
  show('loading-screen', false);
}

function beginLoading() {
  if (pendingLoads++ === 0 && loading.hidden) loadingTimer = setTimeout(revealLoading, 160);
  return () => {
    pendingLoads -= 1;
    if (!pendingLoads && !navigating) clearLoading();
  };
}

for (const form of document.querySelectorAll('form[action^="/auth/"]')) {
  form.addEventListener('submit', (event) => {
    if (navigating) {
      event.preventDefault();
      return;
    }
    navigating = true;
    revealLoading();
  });
}

window.addEventListener('pageshow', (event) => {
  if (!event.persisted) return;
  navigating = false;
  if (!pendingLoads) clearLoading();
});

async function request(path, method = 'GET', data) {
  const options = { method };
  if (data !== undefined) {
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify(data);
  }
  const finish = beginLoading();
  try {
    const response = await fetch(path, options).catch(() => {
      throw new Error('Нет связи с сервером. Попробуйте ещё раз.');
    });
    if (!response.ok) throw new Error(await response.json().catch(() => 'Ошибка сервера.'));
    return response.status === 204 ? undefined : await response.json();
  } finally {
    finish();
  }
}

function element(tag, value, className) {
  const node = document.createElement(tag);
  if (value) node.textContent = value;
  if (className) node.className = className;
  return node;
}

const ageFormat = new Intl.NumberFormat('ru', { style: 'unit', unit: 'year', unitDisplay: 'long' });
const monthFormat = new Intl.NumberFormat('ru', { style: 'unit', unit: 'month', unitDisplay: 'long' });
const dateFormat = new Intl.DateTimeFormat('ru', { dateStyle: 'long', timeZone: 'UTC' });
const weightFormat = new Intl.NumberFormat('ru', { maximumFractionDigits: 3 });

function formatAge(birthday, today) {
  const birth = new Date(birthday + 'T00:00:00Z');
  let months = (today.getFullYear() - birth.getUTCFullYear()) * 12 + today.getMonth() - birth.getUTCMonth();
  if (today.getDate() < birth.getUTCDate()) months -= 1;
  if (months >= 12) return ageFormat.format(Math.floor(months / 12));
  if (months > 0) return monthFormat.format(months);
  return 'Меньше месяца';
}

function updateAge() {
  const birthday = $('birthday').value;
  const today = new Date();
  const valid = birthday && new Date(birthday + 'T00:00:00Z') <= Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  $('pet-age').textContent = valid ? 'Возраст: ' + formatAge(birthday, today) : '';
  show('pet-age', Boolean(valid));
}

function appendStat(stats, label, value, icon) {
  const stat = element('div', '', 'pet-stat');
  const title = element('dt', label);
  title.prepend($(icon).content.cloneNode(true));
  stat.append(title, element('dd', value));
  stats.append(stat);
}

const detail = $('pet-detail');
let selectedPet;

function petPicture(pet) {
  if (!pet.photo) return $('paw-icon').content.cloneNode(true);
  const img = element('img');
  img.alt = 'Фото питомца ' + pet.name;
  img.src = pet.photo;
  return img;
}

function petStats(pet) {
  const stats = element('dl', '', 'pet-stats');
  appendStat(stats, 'Возраст', pet.birthday ? formatAge(pet.birthday, new Date()) : 'Не указан', 'stat-age-icon');
  appendStat(stats, 'Вес', pet.weight == null ? 'Не указан' : weightFormat.format(pet.weight) + ' кг', 'stat-weight-icon');
  return stats;
}

const detailMore = $('detail-more');
const detailTabs = [...detail.querySelectorAll('[data-detail-section]')];

function setDetailMenu(open) {
  show('detail-actions', open);
  detailMore.setAttribute('aria-expanded', String(open));
}

function switchDetailSection(section) {
  if(section==="about") void renderAbout(selectedPet);
  for (const tab of detailTabs) {
    const name = tab.dataset.detailSection;
    tab.setAttribute('aria-pressed', String(name === section));
    show('detail-' + name, name === section);
  }
}

for (const tab of detailTabs) tab.onclick = () => switchDetailSection(tab.dataset.detailSection);
detailMore.onclick = () => setDetailMenu($('detail-actions').hidden);
detail.addEventListener('click', (event) => {
  if (!detailMore.contains(event.target) && !$('detail-actions').contains(event.target)) setDetailMenu(false);
});
detail.addEventListener('cancel', (event) => {
  if ($('detail-actions').hidden) return;
  event.preventDefault();
  setDetailMenu(false);
  detailMore.focus();
});

const vaccineForm = $('vaccine-form');
const canManagePet = (pet) => !pet.shared || pet.fullAccess;
let vaccineDraftId;
let previousVaccinationId;
let vaccineBusy = false;

function todayInput() {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

function formatPetDate(value) {
  return dateFormat.format(new Date(value + 'T00:00:00Z'));
}

function setVaccineStatus(message, error = false) {
  $('vaccine-status').textContent = message;
  $('vaccine-status').classList.toggle('error', error);
  show('vaccine-status', Boolean(message));
}

function closeVaccineForm() {
  show('vaccine-form', false);
  for (const checkbox of $('vaccine-reminders').querySelectorAll('input')) checkbox.checked = false;
}

function openVaccineForm(record, recordId) {
  if (vaccineBusy) return;
  vaccineDraftId = crypto.randomUUID();
  previousVaccinationId = recordId;
  vaccineForm.reset();
  $('vaccine-date').value = $('vaccine-date').max = todayInput();
  $('vaccine-date').min = record?.givenOn || '1900-01-01';
  $('vaccine-name').value = record?.name || '';
  $('vaccine-period').value = record?.validityMonths || '';
  setVaccineStatus('');
  show('vaccine-form');
  $(record ? 'vaccine-date' : 'vaccine-name').focus();
}

function renderVaccines() {
  const entries = Object.entries(selectedPet.vaccinations ?? {}).sort(([, first], [, second]) =>
    second.givenOn.localeCompare(first.givenOn) || second.dueOn.localeCompare(first.dueOn));
  const names = new Set();
  const next = [];
  const today = todayInput();
  const editable = canManagePet(selectedPet);
  const history = entries.map(([id, record]) => {
    const row = element('li', '', 'glass-surface vaccine-entry');
    row.append(element('strong', record.name),
      element('span', 'Сделана ' + formatPetDate(record.givenOn)),
      element('span', 'Действует до ' + formatPetDate(record.dueOn) + ' · ' + monthFormat.format(record.validityMonths)));
    const normalized = record.name.toLocaleLowerCase('ru').replace(/\s+/g, ' ');
    if (!names.has(normalized)) {
      names.add(normalized);
      next.push({ id, record });
    }
    return row;
  });
  const reminders = next.sort((a, b) => a.record.dueOn.localeCompare(b.record.dueOn)).map(({ id, record }) => {
    const row = element('li', '', 'glass-surface vaccine-entry');
    const dueLabel = record.dueOn < today ? 'Просрочено' : record.dueOn === today ? 'Сегодня' : 'Следующая прививка';
    row.append(element('strong', record.name), element('span', dueLabel + ' · ' + formatPetDate(record.dueOn)));
    if (editable) {
      const label = element('label', '', 'share-option');
      const check = element('input');
      check.type = 'checkbox';
      check.setAttribute('aria-label', 'Отметить выполненной: ' + record.name);
      check.onchange = () => {
        if (!check.checked) {
          closeVaccineForm();
          return;
        }
        closeVaccineForm();
        check.checked = true;
        openVaccineForm(record, id);
      };
      label.append(check, 'Выполнено');
      row.append(label);
    }
    return row;
  });
  $('vaccine-history').replaceChildren(...history);
  $('vaccine-reminders').replaceChildren(...reminders);
  $('vaccines-summary').textContent = next.length ? 'Следующая: ' + formatPetDate(next[0].record.dueOn) : 'Нет записей';
  show('vaccine-history-empty', !history.length);
  show('vaccine-reminders-empty', !reminders.length);
  show('add-vaccine', editable);
}

const healthSections = { 'open-vaccines': 'vaccines', 'open-therapy': 'therapy' };
function switchHealthSection(section) {
  for (const [trigger, panel] of Object.entries(healthSections)) {
    show(panel, panel === section);
    $(trigger).setAttribute('aria-expanded', String(panel === section));
  }
}
for (const [trigger, panel] of Object.entries(healthSections)) {
  $(trigger).onclick = () => switchHealthSection($(panel).hidden ? panel : undefined);
}

$('add-vaccine').onclick = () => {
  closeVaccineForm();
  openVaccineForm();
};
$('vaccine-cancel').onclick = () => {
  closeVaccineForm();
  $('add-vaccine').focus();
};
vaccineForm.onsubmit = async (event) => {
  event.preventDefault();
  if (vaccineBusy) return;
  const pet = selectedPet;
  const data = Object.fromEntries(new FormData(vaccineForm));
  data.validityMonths = Number(data.validityMonths);
  if (previousVaccinationId) data.previousId = previousVaccinationId;
  vaccineBusy = true;
  $('vaccine-save').disabled = $('vaccine-cancel').disabled = true;
  setVaccineStatus('');
  try {
    pet.vaccinations = await request('/api/pets/' + pet.id + '/vaccinations/' + vaccineDraftId, 'PUT', data);
    if (selectedPet !== pet) return;
    closeVaccineForm();
    renderVaccines();
    setVaccineStatus('Прививка сохранена.');
    $('add-vaccine').focus();
  } catch (error) {
    if (selectedPet === pet) setVaccineStatus(error.message, true);
  } finally {
    vaccineBusy = false;
    $('vaccine-save').disabled = $('vaccine-cancel').disabled = false;
  }
};

const therapyForm = $('therapy-form');
const therapyFrequency = $('therapy-frequency');
const therapyTimes = $('therapy-times');
const therapyFields = therapyForm.elements;
const mealLabels = { before: 'До еды', with: 'Во время еды', after: 'После еды', either: 'Независимо от еды' };
const doseCount = new Intl.PluralRules('ru');
let therapyId;
let therapyBusy = false;

function setTherapyStatus(message, failed = false) {
  $('therapy-status').textContent = message;
  $('therapy-status').classList.toggle('error', failed);
  show('therapy-status', Boolean(message));
}

function syncTherapyTimes(count, values) {
  while (therapyTimes.children.length > count) therapyTimes.lastElementChild.remove();
  for (let index = therapyTimes.children.length; index < count; index += 1) {
    const label = element('label', 'Приём ' + (index + 1));
    const input = element('input');
    input.type = 'time';
    input.name = 'times';
    input.required = true;
    label.append(input);
    therapyTimes.append(label);
  }
  if (values) {
    [...therapyTimes.querySelectorAll('input')].forEach((input, index) => {
      input.value = values[index] || '';
    });
  }
}

function openTherapyForm(id, record) {
  if (therapyBusy) return;
  therapyId = id || crypto.randomUUID();
  therapyForm.reset();
  for (const name of ['name', 'startOn', 'endOn', 'dose', 'method', 'meal', 'instructions']) {
    therapyFields.namedItem(name).value = record?.[name] || (name === 'startOn' ? todayInput() : '');
  }
  therapyFields.namedItem('endOn').min = therapyFields.namedItem('startOn').value;
  therapyFrequency.value = record?.times.length || 1;
  syncTherapyTimes(Number(therapyFrequency.value), record?.times || []);
  setTherapyStatus('');
  show('therapy-form');
  renderTherapy();
  therapyFields.namedItem('name').focus();
}

function therapyStatus(record, today) {
  if (record.startOn > today) return 'Запланирован';
  if (record.endOn && record.endOn < today) return 'Завершён';
  return record.endOn ? 'Идёт курс' : 'Постоянный приём';
}

function renderTherapy() {
  const today = todayInput();
  const editable = canManagePet(selectedPet);
  const records = Object.entries(selectedPet.therapy ?? {}).sort(([, a], [, b]) =>
    Number(Boolean(a.endOn && a.endOn < today)) - Number(Boolean(b.endOn && b.endOn < today)) ||
    b.startOn.localeCompare(a.startOn));
  const rows = records.map(([id, record]) => {
    const row = element('li', '', 'glass-surface vaccine-entry therapy-entry');
    row.hidden = !therapyForm.hidden && id === therapyId;
    const header = element('div', '', 'therapy-entry-head');
    const name = element('strong', record.name);
    if (editable) {
      const open = element('button', record.name, 'therapy-open');
      open.type = 'button';
      open.id = 'therapy-entry-' + id;
      open.setAttribute('aria-label', 'Редактировать препарат: ' + record.name);
      open.onclick = () => openTherapyForm(id, record);
      name.replaceChildren(open);
      row.classList.add('therapy-editable');
    }
    header.append(name, element('span', therapyStatus(record, today), 'therapy-pill'));
    if (!record.endOn && record.startOn > today) header.append(element('span', 'Постоянный приём', 'therapy-pill'));
    const dates = record.endOn
      ? 'С ' + formatPetDate(record.startOn) + ' по ' + formatPetDate(record.endOn)
      : 'С ' + formatPetDate(record.startOn);
    const period = element('span', '', 'therapy-line');
    period.append($('stat-age-icon').content.cloneNode(true), dates);
    const schedule = element('span', '', 'therapy-line');
    schedule.append($('therapy-time-icon').content.cloneNode(true),
      record.times.length + (doseCount.select(record.times.length) === 'few' ? ' раза' : ' раз') + ' в день · ' + record.times.join(', '));
    row.append(header, period, schedule);
    const usage = [record.dose, record.method, mealLabels[record.meal]].filter(Boolean).join(' · ');
    if (usage) row.append(element('span', usage));
    if (record.instructions) row.append(element('p', record.instructions, 'therapy-instructions'));
    return row;
  });
  const active = records.filter(([, record]) => record.startOn <= today && (!record.endOn || record.endOn >= today)).length;
  $('therapy-summary').textContent = active ? 'Активных курсов: ' + active : records.length ? 'Записей: ' + records.length : 'Нет записей';
  $('therapy-list').replaceChildren(...rows);
  show('therapy-empty', !records.length);
  show('add-therapy', editable);
}

$('add-therapy').onclick = () => openTherapyForm();
$('therapy-cancel').onclick = () => {
  show('therapy-form', false);
  renderTherapy();
  setTherapyStatus('');
  ($('therapy-entry-' + therapyId) || $('add-therapy')).focus();
};
therapyFrequency.oninput = () => {
  if (therapyFrequency.validity.valid) syncTherapyTimes(Number(therapyFrequency.value));
};
therapyFields.namedItem('startOn').oninput = (event) => {
  therapyFields.namedItem('endOn').min = event.target.value || '1900-01-01';
};

therapyForm.onsubmit = async (event) => {
  event.preventDefault();
  if (therapyBusy) return;
  const pet = selectedPet;
  const data = new FormData(therapyForm);
  const record = { ...Object.fromEntries(data), times: data.getAll('times') };
  therapyBusy = true;
  $('therapy-save').disabled = $('therapy-cancel').disabled = true;
  setTherapyStatus('');
  try {
    pet.therapy = await request('/api/pets/' + pet.id + '/therapy/' + therapyId, 'PUT', record);
    if (selectedPet !== pet) return;
    show('therapy-form', false);
    renderTherapy();
    setTherapyStatus('Препарат сохранён.');
    ($('therapy-entry-' + therapyId) || $('add-therapy')).focus();
  } catch (error) {
    if (selectedPet === pet) setTherapyStatus(error.message, true);
  } finally {
    therapyBusy = false;
    $('therapy-save').disabled = $('therapy-cancel').disabled = false;
  }
};

async function renderAbout(pet) {
  const values = [['Имя',pet.name],['Вид',pet.species],['Порода',pet.breed],['Пол',pet.sex],
    ['Дата рождения',pet.birthday && formatPetDate(pet.birthday)],['Возраст',pet.birthday && formatAge(pet.birthday,new Date())],
    ['Вес',pet.weight != null && weightFormat.format(pet.weight)+' кг']];
  $('about-data').replaceChildren(...values.flatMap(([label,value])=>[element('dt',label),element('dd',value||'—')]));
  const list=$('about-members');
  list.replaceChildren();
  try {
    const rows=await request('/api/pets/'+pet.id+'/members');
    if(selectedPet!==pet) return;
    list.replaceChildren(...rows.map(member=>{
      const li=element('li');
      li.append(element('strong',member.name),element('span',['Просмотр','Полный доступ','Владелец'][member.level]),
        element('small',member.subscribed?'Уведомления включены':'Уведомления выключены'));
      return li;
    }));
  } catch(error){if(selectedPet===pet) list.textContent=error.message;}
}

let botAvailable=false, botState={subscriptions:[]};
let subscriptionBusy = false;
const detailBell = $('detail-bell');

function syncSubscriptionButton() {
  const subscribed = botState.subscriptions.includes(selectedPet?.id);
  detailBell.setAttribute('aria-pressed', String(subscribed));
  detailBell.disabled = subscriptionBusy;
}

let botStatusTimer;
let botProfileBusy = false;

async function refreshBot(action, data) {
  botState = await request('/api/reminders'+(action?'/'+action:''),action?'POST':'GET',data);
  renderBotState();
}

function renderBotState() {
  $('bot-state').textContent = botState.returnFailed ? 'Telegram подключён. Открыть кабинет можно из текущего профиля.'
    : botState.linked ? 'Telegram подключён.'
    : botState.candidate ? 'Подтвердите чат «' + botState.candidate + '» для уведомлений и возврата в кабинет из Telegram.'
    : botState.pending ? 'Нажмите «Старт» в чате с ботом.'
    : 'Подключите личный чат для напоминаний.';
  show('bot-confirm', Boolean(botState.candidate));
  show('bot-connect', !botState.linked && !botState.candidate);
  $('bot-connect').textContent = botState.pending ? 'Открыть Telegram' : 'Подключить Telegram';
  syncSubscriptionButton();
  clearTimeout(botStatusTimer);
  if (botState.pending && !$('profile-view').hidden && !document.hidden) {
    botStatusTimer = setTimeout(checkBotStatus, 3000);
  }
}

async function checkBotStatus() {
  if (!botAvailable || $('profile-view').hidden || document.hidden || botProfileBusy) return;
  try {
    const response = await fetch('/api/reminders');
    if (!response.ok) return;
    if (botProfileBusy) return;
    const state = await response.json();
    if (botProfileBusy) return;
    botState = state;
    renderBotState();
  } catch {
    if (botState.pending) botStatusTimer = setTimeout(checkBotStatus, 5000);
  }
}

$('bot-connect').onclick = async () => {
  botProfileBusy = true;
  $('bot-connect').disabled = true;
  try {
    const { url } = await request('/api/reminders/link', 'POST');
    botState = { ...botState, pending: true };
    renderBotState();
    location.assign(url);
  } catch (error) {
    $('bot-state').textContent = error.message;
  } finally {
    botProfileBusy = false;
    $('bot-connect').disabled = false;
  }
};
$('bot-confirm').onclick = async () => {
  botProfileBusy = true;
  $('bot-confirm').disabled = true;
  try {
    await refreshBot('confirm');
  } catch (error) {
    $('bot-state').textContent = error.message;
  } finally {
    botProfileBusy = false;
    $('bot-confirm').disabled = false;
  }
};
document.addEventListener('visibilitychange', checkBotStatus);
window.addEventListener('pageshow', checkBotStatus);

function showSubscriptionStatus(id, message) {
  $(id).textContent = message;
  show(id, Boolean(message));
}

async function changeSubscription(on) {
  if (subscriptionBusy) return;
  const pet = selectedPet;
  subscriptionBusy = true;
  syncSubscriptionButton();
  showSubscriptionStatus('detail-bell-status', '');
  try {
    if (!botAvailable) throw new Error('Telegram-уведомления пока недоступны.');
    if (on && !botState.linked) throw new Error('Подключите Telegram в разделе «Профиль».');
    await refreshBot('subscribe', { pet: pet.id, on });
    if (selectedPet !== pet || !detail.open) return;
    const message = botState.subscriptions.includes(pet.id) ? 'Напоминания включены.' : 'Напоминания выключены.';
    showSubscriptionStatus('detail-bell-status', message);
    if (!$('detail-about').hidden) await renderAbout(pet);
  } catch (error) {
    if (selectedPet === pet && detail.open) showSubscriptionStatus('detail-bell-status', error.message);
  } finally {
    subscriptionBusy = false;
    syncSubscriptionButton();
  }
}

detailBell.onclick = () => changeSubscription(!botState.subscriptions.includes(selectedPet.id));

function openDetail(pet) {
  selectedPet = pet;
  showSubscriptionStatus('detail-bell-status', '');
  syncSubscriptionButton();
  $('pet-detail-title').textContent = pet.name;
  $('detail-photo').replaceChildren(petPicture(pet));
  $('detail-note').textContent = pet.notes || 'Заметок пока нет.';
  $('detail-info').replaceChildren(petStats(pet));
  switchHealthSection();
  show('therapy-form', false);
  setTherapyStatus('');
  renderTherapy();
  show('detail-more', canManagePet(pet));
  closeVaccineForm();
  setVaccineStatus('');
  renderVaccines();
  setDetailMenu(false);
  switchDetailSection('health');
  detail.showModal();
  detail.scrollTop = 0;
}

// Older Safari versions dispatch backdrop taps to the dialog itself.
if (!('closedBy' in detail)) {
  const isBackdrop = (event) => {
    if (event.target !== detail) return false;
    const { left, right, top, bottom } = detail.getBoundingClientRect();
    return event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom;
  };
  let startedOutside = false;
  detail.addEventListener('pointerdown', (event) => { startedOutside = isBackdrop(event); });
  detail.addEventListener('pointercancel', () => { startedOutside = false; });
  detail.addEventListener('click', (event) => {
    if (startedOutside && isBackdrop(event)) detail.close();
    startedOutside = false;
  });
}

$('detail-close').onclick = () => detail.close();
$('detail-edit').onclick = () => { detail.close(); openEditor(selectedPet); };
$('detail-share').onclick = () => { detail.close(); openSharing(selectedPet); };
$('detail-delete').onclick = () => { detail.close(); confirmDelete(selectedPet); };

function render() {
  show('empty', !pets.length);
  $('pets').replaceChildren(...pets.map(pet => {
    const card = element('li', '', 'card');
    const picture = element('div', '', 'card-photo');
    const image = petPicture(pet);
    if (pet.photo) image.loading = 'lazy';
    picture.append(image);
    const content = element('div', '', 'card-body');
    const heading = element('h3', pet.name);
    const open = element('button', pet.name, 'card-open');
    open.id = 'pet-' + pet.id;
    open.setAttribute('aria-haspopup', 'dialog');
    open.onclick = () => openDetail(pet);
    heading.replaceChildren(open);
    const profile = $('card-profile-button').content.firstElementChild.cloneNode(true);
    profile.setAttribute('aria-label', 'Профиль: ' + pet.name);
    profile.onclick = open.onclick;
    content.append(heading, petStats(pet), profile);
    card.append(picture, content);
    return card;
  }));
}

function setShareStatus(message, error = false) {
  $('share-status').textContent = message;
  $('share-status').classList.toggle('error', error);
}

function setSharingBusy(busy) {
  shareBusy = busy;
  $('share-submit').disabled = busy;
  $('share-close').disabled = $('share-search').disabled = busy;
  for (const control of shareDialog.querySelectorAll('#share-list button, #share-list input, #share-results button')) control.disabled = busy;
}

function accountIdentity({ name, provider, username, email }) {
  const identity = element('div', '', 'share-identity');
  identity.append(element('strong', name), element('small', username ? 'Telegram · @' + username : [provider, email].filter(Boolean).join(' · ')));
  return identity;
}

async function listShares(path) {
  const members = await request(path);
  const items = members.map((account) => {
    const { id, name, fullAccess } = account;
    const row = element('li');
    const remove = element('button', 'Отозвать');
    remove.type = 'button';
    remove.disabled = shareBusy;
    remove.setAttribute('aria-label', 'Отозвать доступ для ' + name);
    remove.addEventListener('click', () => changeSharing(path, path + '/' + id, 'DELETE'));
    const mode = element('label', '', 'share-option');
    const toggle = element('input');
    toggle.type = 'checkbox';
    toggle.disabled = shareBusy;
    toggle.checked = fullAccess;
    toggle.setAttribute('aria-label', 'Полный доступ для ' + name);
    toggle.addEventListener('change', async () => {
      if (!await changeSharing(path, path + '/' + id, 'PUT', { fullAccess: toggle.checked })) {
        toggle.checked = fullAccess;
      }
    });
    mode.append(toggle, 'Полный доступ');
    const member = element('div', '', 'share-member');
    member.append(accountIdentity(account), mode);
    row.append(member, remove);
    return row;
  });
  $('share-list').replaceChildren(...items);
  show('share-list-title', items.length > 0);
}

async function changeSharing(path, target, method, data) {
  if (shareBusy) return;
  setSharingBusy(true);
  setShareStatus('');
  try {
    await request(target, method, data);
    if (method === 'POST') {
      $('share-form').reset();
      $('share-results').replaceChildren();
    }
    await listShares(path);
    setShareStatus({ POST: 'Доступ предоставлен.', PUT: 'Права обновлены.', DELETE: 'Доступ отозван.' }[method]);
    return true;
  } catch (error) {
    setShareStatus(error.message, true);
    return false;
  } finally {
    setSharingBusy(false);
  }
}

async function openSharing(pet) {
  sharingPet = '/api/pets/' + pet.id + '/shares';
  $('share-pet-name').textContent = pet.name;
  $('share-form').reset();
  $('share-list').replaceChildren();
  $('share-results').replaceChildren();
  show('share-list-title', false);
  setShareStatus('');
  setSharingBusy(true);
  shareDialog.showModal();
  try {
    await listShares(sharingPet);
    setShareStatus('');
  } catch (error) {
    setShareStatus(error.message, true);
  } finally {
    setSharingBusy(false);
  }
}

$('share-close').onclick = () => { if (!shareBusy) shareDialog.close(); };
shareDialog.addEventListener('cancel', (event) => { if (shareBusy) event.preventDefault(); });
$('share-search').oninput = () => {
  $('share-results').replaceChildren();
  setShareStatus('');
};
$('share-form').onsubmit = async (event) => {
  event.preventDefault();
  if (shareBusy) return;
  const path = sharingPet;
  const query = $('share-search').value.trim();
  $('share-results').replaceChildren();
  setShareStatus('');
  setSharingBusy(true);
  try {
    const accounts = await request(path.replace(/shares$/, 'share-accounts') + '?' + new URLSearchParams({ q: query }));
    const rows = accounts.map(account => {
      const row = element('li');
      const choose = element('button', '', 'secondary share-result');
      choose.type = 'button';
      choose.append(accountIdentity(account), element('span', 'Выбрать', 'share-result-action'));
      choose.onclick = () => changeSharing(path, path, 'POST', { recipientId: account.id });
      row.append(choose);
      return row;
    });
    $('share-results').replaceChildren(...rows);
    if (!rows.length) setShareStatus('Новых получателей не найдено.');
  } catch (error) {
    setShareStatus(error.message, true);
  } finally {
    setSharingBusy(false);
  }
};

function setPhoto(value) {
  photo = value;
  if (value) $('preview').src = value;
  else $('preview').removeAttribute('src');
  show('preview', Boolean(value));
  show('photo-placeholder', !value);
  $('photo-action').textContent = value ? 'Настроить фото' : 'Добавить фото';
  $('pick-photo').setAttribute('aria-label', $('photo-action').textContent);
}

function openEditor(pet) {
  editing = pet?.id;
  form.reset();
  photoRevision += 1;
  $('save').disabled = false;
  $('form-error').textContent = '';
  $('editor-title').textContent = pet ? 'Редактировать карточку' : 'Новый питомец';
  for (const field of ['name', 'species', 'breed', 'sex', 'birthday', 'weight', 'notes']) {
    form.elements.namedItem(field).value = pet?.[field] ?? '';
  }
  setPhoto(pet?.photo || '');
  updateAge();
  editor.showModal();
  editor.querySelector('.editor-body').scrollTop = 0;
}

$('add').onclick = () => openEditor();
$('cancel').onclick = editor.querySelector('.close').onclick = () => editor.close();
$('keep').onclick = () => confirmation.close();
$('birthday').oninput = updateAge;
function confirmDelete(pet) {
  deleting = pet.id;
  $('delete-name').textContent = 'Будет удалена карточка питомца «' + pet.name + '».';
  $('delete-error').textContent = '';
  confirmation.showModal();
}

const cropDialog = $('crop-dialog');
const cropCanvas = $('crop-canvas');
const cropContext = cropCanvas.getContext('2d');
let cropImage, cropX, cropY, drag;

function drawCrop() {
  if (!cropImage) return;
  const scale = Number($('crop-zoom').value) * Math.max(cropCanvas.width / cropImage.width, cropCanvas.height / cropImage.height);
  const width = cropImage.width * scale;
  const height = cropImage.height * scale;
  const marginX = Math.max(0, (width - cropCanvas.width) / 2);
  const marginY = Math.max(0, (height - cropCanvas.height) / 2);
  cropX = Math.max(-marginX, Math.min(marginX, cropX));
  cropY = Math.max(-marginY, Math.min(marginY, cropY));
  cropContext.fillStyle = '#fff';
  cropContext.fillRect(0, 0, cropCanvas.width, cropCanvas.height);
  cropContext.drawImage(cropImage, -marginX + cropX, -marginY + cropY, width, height);
}

function showCrop(image) {
  cropImage?.close?.();
  cropImage = image;
  cropX = cropY = 0;
  $('crop-zoom').value = '1';
  drawCrop();
  show('crop-error', false);
  if (!cropDialog.open) cropDialog.showModal();
}

async function prepareCrop(file) {
  const revision = ++photoRevision;
  $('save').disabled = true;
  $('crop-apply').disabled = true;
  $('form-error').textContent = '';
  show('crop-error', false);
  const finish = beginLoading();
  try {
    let source;
    if (file) {
      if (file.size > 20 * 1024 * 1024) throw new Error('Выберите фото размером до 20 МБ.');
      source = await createImageBitmap(file).catch(() => { throw new Error('Выберите фото в формате JPEG, PNG или WebP.'); });
    } else {
      source = new Image();
      source.src = photo;
      await source.decode();
    }
    if (revision !== photoRevision || !editor.open) {
      source.close?.();
      return;
    }
    showCrop(source);
  } catch (error) {
    if (revision !== photoRevision || !editor.open) return;
    const message = file ? error.message : 'Не удалось открыть текущее фото.';
    if (cropDialog.open) {
      $('crop-error').textContent = message;
      show('crop-error');
    } else {
      $('form-error').textContent = message;
    }
  } finally {
    finish();
    if (revision === photoRevision) {
      $('save').disabled = false;
      $('crop-apply').disabled = !cropImage;
    }
  }
}

$('pick-photo').onclick = () => photo ? prepareCrop() : $('photo').click();
$('crop-pick').onclick = () => $('photo').click();
$('photo').onchange = () => {
  const [file] = $('photo').files;
  $('photo').value = '';
  if (file) return prepareCrop(file);
};
$('crop-close').onclick = () => cropDialog.close();
cropDialog.onclose = () => {
  photoRevision += 1;
  cropImage?.close?.();
  cropImage = drag = undefined;
  $('save').disabled = false;
};
$('crop-zoom').oninput = drawCrop;
$('crop-center').onclick = () => { cropX = cropY = 0; drawCrop(); };
$('crop-apply').onclick = () => {
  if (!cropImage) return;
  setPhoto(cropCanvas.toDataURL('image/jpeg', 0.85));
  cropDialog.close();
};
cropCanvas.onpointerdown = (event) => {
  cropCanvas.setPointerCapture(event.pointerId);
  drag = { x: event.clientX, y: event.clientY };
};
cropCanvas.onpointermove = (event) => {
  if (!drag) return;
  cropX += (event.clientX - drag.x) * cropCanvas.width / cropCanvas.clientWidth;
  cropY += (event.clientY - drag.y) * cropCanvas.height / cropCanvas.clientHeight;
  drag = { x: event.clientX, y: event.clientY };
  drawCrop();
};
cropCanvas.onlostpointercapture = () => { drag = undefined; };
cropCanvas.onkeydown = (event) => {
  const move = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
  if (!move) return;
  event.preventDefault();
  cropX += move[0] * 16;
  cropY += move[1] * 16;
  drawCrop();
};

function setEditorActionsDisabled(disabled) {
  for (const id of ['save', 'cancel', 'pick-photo', 'photo']) {
    $(id).disabled = disabled;
  }
  editor.querySelector('.close').disabled = disabled;
}

form.onsubmit = async (event) => {
  event.preventDefault();
  if ($('save').disabled) return;
  const data = Object.fromEntries(new FormData(form));
  data.weight = data.weight ? Number(data.weight) : null;
  data.photo = photo;
  setEditorActionsDisabled(true);
  $('form-error').textContent = '';
  const preventClose = (cancel) => cancel.preventDefault();
  editor.addEventListener('cancel', preventClose);
  try {
    const saved = await request(editing ? '/api/pets/' + editing : '/api/pets', editing ? 'PUT' : 'POST', data);
    pets = editing ? pets.map(pet => pet.id === saved.id ? { ...pet, ...saved } : pet) : [saved, ...pets];
    render();
    editor.close();
    ($('pet-' + saved.id) || $('add')).focus();
  } catch (error) {
    $('form-error').textContent = error.message;
  } finally {
    editor.removeEventListener('cancel', preventClose);
    setEditorActionsDisabled(false);
  }
};

$('delete-form').onsubmit = async (event) => {
  event.preventDefault();
  if ($('delete').disabled) return;
  const id = deleting;
  if (!id) return;
  $('delete').disabled = $('keep').disabled = true;
  $('delete-error').textContent = '';
  const preventClose = (cancel) => cancel.preventDefault();
  confirmation.addEventListener('cancel', preventClose);
  try {
    await request('/api/pets/' + id, 'DELETE');
    pets = pets.filter(pet => pet.id !== id);
    render();
    confirmation.close();
    if (editor.open) editor.close();
    $('add').focus();
  } catch (error) {
    $('delete-error').textContent = error.message;
  } finally {
    confirmation.removeEventListener('cancel', preventClose);
    $('delete').disabled = $('keep').disabled = false;
  }
};

const workspace = document.querySelector('main');
const workspaceBackground = $('workspace-background');
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let backgroundFrame = null;

workspace.addEventListener('scroll', () => {
  if (reducedMotion.matches || backgroundFrame !== null) return;
  backgroundFrame = requestAnimationFrame(() => {
    backgroundFrame = null;
    const shift = Math.min(115, Math.max(0, workspace.scrollTop) * .17);
    workspaceBackground.style.setProperty('--scene-shift', -shift + 'px');
  });
}, { passive: true });

reducedMotion.addEventListener('change', () => {
  if (reducedMotion.matches) workspaceBackground.style.removeProperty('--scene-shift');
});
const tabs = Array.from($('workspace-tabs').querySelectorAll('[data-view]'));
function switchView(view) {
  for (const tab of tabs) {
    const selected = tab.dataset.view === view;
    show(tab.dataset.view, selected);
    if (selected) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }
  workspace.scrollTop = 0;
  if (view === 'calendar-view') renderAgenda();
  if (view === 'profile-view' && botAvailable) refreshBot().catch(e=>{$('bot-state').textContent=e.message;});
}
for (const tab of tabs) tab.onclick = () => switchView(tab.dataset.view);

const today = new Date();
const month = new Date(today.getFullYear(), today.getMonth(), 1);
let selectedDay = todayInput();
const monthTitle = new Intl.DateTimeFormat('ru', { month: 'long', year: 'numeric' });
const fullDate = new Intl.DateTimeFormat('ru', { dateStyle: 'full' });

function calendarDate(date) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

function entriesForDay(day) {
  const entries = [];
  for (const pet of pets) {
    const byTime = new Map();
    for (const [therapyId, course] of Object.entries(pet.therapy ?? {})) {
      if (day < course.startOn || (course.endOn && day > course.endOn)) continue;
      for (const time of course.times) {
        const key = [therapyId, day, time].join('/');
        byTime.set(key, { therapyId, name: course.name, dose: course.dose, time, day, actualTime: null });
      }
    }
    for (const [key, mark] of Object.entries(pet.therapyMarks ?? {})) {
      if (mark.day === day) byTime.set(key, mark);
    }
    for (const [key, entry] of byTime) entries.push({ ...entry, key, pet });
  }
  return entries.sort((a, b) => a.time.localeCompare(b.time) || a.pet.name.localeCompare(b.pet.name, 'ru'));
}

function localTime() {
  const now = new Date();
  return String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
}

function agendaRow(entry) {
  const row = element('li', '', 'agenda-entry');
  const description = element('div', '', 'agenda-drug');
  description.append(element('strong', entry.name), element('span', [entry.pet.name, entry.dose].filter(Boolean).join(' · ')));
  const controls = element('label', '', 'agenda-controls');
  const checkbox = element('input');
  checkbox.type = 'checkbox';
  const canMark = entry.day <= todayInput() && canManagePet(entry.pet);
  checkbox.disabled = !canMark;
  function syncMark() {
    checkbox.checked = Boolean(entry.actualTime);
    const actual = entry.actualTime ? ' · фактическое время ' + entry.actualTime : '';
    checkbox.setAttribute('aria-label', [entry.name, entry.pet.name, entry.time].join(', ') + actual);
    controls.title = actual ? 'Фактическое время ' + entry.actualTime : '';
  }
  syncMark();
  const checkmark = element('span', '', 'agenda-checkmark');
  checkmark.setAttribute('aria-hidden', 'true');
  controls.append(checkbox, checkmark);
  const status = element('span', '', 'agenda-status');
  status.setAttribute('role', 'status');
  row.append(description, controls, status);

  if (canMark) checkbox.onchange = async () => {
    checkbox.disabled = true;
    const actualTime = checkbox.checked ? localTime() : null;
    status.textContent = '';
    try {
      const current = await request('/api/pets/' + entry.pet.id + '/therapy/' + entry.therapyId + '/mark',
        'PUT', { day: entry.day, time: entry.time, actualTime });
      entry.pet.therapyMarks ??= {};
      entry.pet.therapyMarks[entry.key] = current;
      entry.actualTime = current.actualTime;
    } catch (error) {
      status.textContent = error.message;
    } finally {
      syncMark();
      checkbox.disabled = false;
    }
  };
  return row;
}

const agendaPeriods = [
  { key: 'night', title: 'Ночь', end: '06:00' },
  { key: 'morning', title: 'Утро', end: '12:00' },
  { key: 'day', title: 'День', end: '18:00' },
  { key: 'evening', title: 'Вечер', end: '24:00' },
];

function renderAgenda() {
  $('agenda-date').textContent = formatPetDate(selectedDay);
  const entries = entriesForDay(selectedDay);
  const timeline = new Map();
  for (const entry of entries) {
    if (!timeline.has(entry.time)) timeline.set(entry.time, []);
    timeline.get(entry.time).push(entry);
  }

  let start = '00:00';
  const periods = [];
  for (const { key, title, end } of agendaPeriods) {
    const slots = [...timeline].filter(([time]) => time >= start && time < end);
    start = end;
    if (!slots.length) continue;
    const period = element('section', '', 'agenda-period');
    period.dataset.period = key;
    const periodHeading = element('h3');
    const icon = $('agenda-period-icon').content.cloneNode(true);
    icon.querySelector('use').setAttribute('href', '#agenda-' + key + '-icon');
    periodHeading.append(icon, title);
    period.append(periodHeading);
    for (const [time, medications] of slots) {
      const slot = element('div', '', 'agenda-slot');
      const heading = element('h4', '', 'agenda-time');
      heading.append($('therapy-time-icon').content.cloneNode(true), time);
      const list = element('ul', '', 'agenda-medications');
      list.append(...medications.map(agendaRow));
      slot.append(heading, list);
      period.append(slot);
    }
    periods.push(period);
  }
  $('agenda-list').replaceChildren(...periods);
  show('agenda-empty', !entries.length);
}

function renderCalendar() {
  $('month').textContent = monthTitle.format(month).replace(/ г\.$/, '');
  const blanks = (month.getDay() + 6) % 7;
  const count = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const cells = Array.from({ length: blanks }, () => element('span'));
  for (let day = 1; day <= count; day += 1) {
    const date = new Date(month.getFullYear(), month.getMonth(), day);
    const dateKey = calendarDate(date);
    const button = element('button', String(day));
    button.setAttribute('aria-label', fullDate.format(date));
    button.setAttribute('aria-pressed', String(selectedDay === dateKey));
    if (date.toDateString() === today.toDateString()) button.setAttribute('aria-current', 'date');
    button.onclick = () => {
      selectedDay = dateKey;
      renderAgenda();
      for (const cell of $('days').querySelectorAll('button')) cell.setAttribute('aria-pressed', String(cell === button));
    };
    cells.push(button);
  }
  $('days').replaceChildren(...cells);
}
for (const [id, delta] of [['calendar-prev', -1], ['calendar-next', 1]]) {
  $(id).onclick = () => {
    month.setMonth(month.getMonth() + delta);
    const currentDay = todayInput();
    const first = calendarDate(month);
    selectedDay = first.slice(0, 7) === currentDay.slice(0, 7) ? currentDay : first;
    renderCalendar();
    renderAgenda();
  };
}
renderCalendar();

function detectTelegramMiniApp(parameters) {
  const launchedHere = location.pathname === '/mini-app' || parameters.has('tgWebAppData') || parameters.has('tgWebAppPlatform');
  let isMiniApp = launchedHere;
  try {
    if (launchedHere) sessionStorage.setItem('mypet-mini-app', '1');
    isMiniApp ||= sessionStorage.getItem('mypet-mini-app') === '1';
  } catch {
    // The current launch still works in a WebView with storage disabled.
  }
  document.body.classList.toggle('telegram-mini-app', isMiniApp);
  return isMiniApp;
}

const launchParameters = new URLSearchParams(location.hash.slice(1).replace(/^\?/, ''));
const miniApp = detectTelegramMiniApp(launchParameters);
const initData = launchParameters.get('tgWebAppData');
let telegramReturnCode = launchParameters.get('telegramReturn');
if (initData || telegramReturnCode) history.replaceState(null, '', location.pathname + location.search);
if (miniApp && window.visualViewport) {
  function syncMiniHeight() {
    document.body.style.setProperty('--mini-viewport-height', window.visualViewport.height + 'px');
  }
  window.visualViewport.addEventListener('resize', syncMiniHeight, { passive: true });
  syncMiniHeight();
}

$('mini-app-login').onclick = () => initialize();

function savedCalendarDay(){ try{return sessionStorage.getItem('mypet-calendar-day');}catch{return '';}}
function saveCalendarDay(day){try{sessionStorage.setItem('mypet-calendar-day',day);}catch{}}
async function initialize() {
  const finish = beginLoading();
  if (loading.showPopover) loading.setAttribute('popover', 'manual');
  revealLoading();
  try {
    let session = await request('/api/session');
    let launchError = '';
    let returnedFromTelegram = false;
    if (telegramReturnCode) {
      const code = telegramReturnCode;
      telegramReturnCode = null;
      try {
        const signedIn = await request('/auth/telegram/return', 'POST', { code });
        session = { ...session, ...signedIn, reminders: true };
        returnedFromTelegram = true;
      } catch (error) {
        launchError = error.message;
      }
    }
    if (miniApp && session.telegram && !session.name) {
      if (initData) {
        try {
          const signedIn = await request('/auth/telegram/mini-app', 'POST', { initData });
          session = { ...session, ...signedIn };
        } catch (error) {
          launchError = error.message;
        }
      } else {
        launchError = 'Чтобы войти, закройте My Pet и откройте его кнопкой приложения у бота Telegram.';
      }
    }
    const targetDay=new URLSearchParams(location.search).get('calendar');
    if(targetDay && !session.name) saveCalendarDay(targetDay);
    const loginError = new URLSearchParams(location.search).get('login');
    const failed = Boolean(loginError);
    const failureMessage = 'Не удалось войти через ' + (loginError === 'telegram' ? 'Telegram' : 'Google') + '. Попробуйте ещё раз.';
    if (session.name) {
      $('username').textContent = session.name;
      show('login-header', false);
      document.body.classList.add('signed-in');
      pets = await request('/api/pets');
      render();
      show('workspace-tabs');
      botAvailable=Boolean(session.reminders);
      show('bot-profile',botAvailable);
      if(botAvailable) await refreshBot().catch(e=>{$('bot-state').textContent=e.message;});
      const calendarDay=new URLSearchParams(location.search).get('calendar') || savedCalendarDay();
      if(calendarDay && /^\d{4}-\d{2}-\d{2}$/.test(calendarDay)){
        selectedDay=calendarDay;month.setFullYear(Number(calendarDay.slice(0,4)),Number(calendarDay.slice(5,7))-1,1);
        renderCalendar();switchView('calendar-view');saveCalendarDay('');
      }else switchView(returnedFromTelegram ? 'profile-view' : 'cabinet');
      $('status').textContent = launchError || (failed ? failureMessage : '');
      show('status', failed || Boolean(launchError));
    } else {
      show('login-header');
      $('google').disabled = !session.google;
      show('telegram-login', session.telegram && !miniApp);
      show('mini-app-login', session.telegram && miniApp && Boolean(initData));
      const message = launchError || (failed ? failureMessage : (session.google || session.telegram) ? '' : 'Вход пока не настроен.');
      $('login-status').textContent = message;
      $('login-status').classList.toggle('error', failed || Boolean(launchError));
      show('login-status', Boolean(message));
      show('demo', session.demo);
      show('status', false);
      show('welcome');
    }
    if (location.search) history.replaceState(null, '', location.pathname);
  } catch (error) {
    $('status').textContent = error.message;
    show('status');
    show('login-header', !document.body.classList.contains('signed-in'));
  } finally {
    finish();
  }
}
initialize();
