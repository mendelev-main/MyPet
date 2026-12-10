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

async function request(path, method = 'GET', data) {
  const options = { method };
  if (data !== undefined) {
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify(data);
  }
  let response;
  try {
    response = await fetch(path, options);
  } catch {
    throw new Error('Нет связи с сервером. Попробуйте ещё раз.');
  }
  if (!response.ok) throw new Error(await response.json().catch(() => 'Ошибка сервера.'));
  return response.status === 204 ? undefined : response.json();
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

function appendStat(stats, label, value) {
  const stat = element('div', '', 'pet-stat');
  stat.append(element('dt', label), element('dd', value));
  stats.append(stat);
}

function render() {
  $('count').textContent = 'Карточек: ' + pets.length;
  show('empty', !pets.length);
  const today = new Date();
  $('pets').replaceChildren(...pets.map(pet => {
    const card = element('li', '', 'card');
    const picture = element('div', '', 'card-photo');
    if (pet.photo) {
      const img = element('img');
      img.alt = 'Фото питомца ' + pet.name;
      img.src = pet.photo;
      img.loading = 'lazy';
      picture.append(img);
    } else {
      picture.append($('paw-icon').content.cloneNode(true));
    }
    const content = element('div', '', 'card-body');
    content.append(element('h3', pet.name));
    if (pet.shared) content.append(element('span', 'Общий питомец', 'shared-label'));
    const stats = element('dl', '', 'pet-stats');
    appendStat(stats, 'Возраст', pet.birthday ? formatAge(pet.birthday, today) : 'Не указан');
    appendStat(stats, 'Вес', pet.weight == null ? 'Не указан' : weightFormat.format(pet.weight) + ' кг');
    content.append(stats, element('p', [pet.species, pet.breed, pet.sex].filter(Boolean).join(' · ')));
    if (pet.birthday) {
      const date = element('time', dateFormat.format(new Date(pet.birthday)));
      date.dateTime = pet.birthday;
      const birthday = element('p', 'Дата рождения: ');
      birthday.append(date);
      content.append(birthday);
    }
    if (pet.notes) content.append(element('p', pet.notes));
    if (!pet.shared) {
      const actions = element('div', '', 'actions');
      const edit = element('button', 'Редактировать');
      edit.id = 'pet-' + pet.id;
      const remove = element('button', 'Удалить');
      const share = element('button', 'Общий доступ');
      edit.addEventListener('click', () => openEditor(pet));
      remove.addEventListener('click', () => confirmDelete(pet));
      share.addEventListener('click', () => openSharing(pet));
      actions.append(edit, share, remove);
      content.append(actions);
    }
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
  $('share-close').disabled = busy;
  for (const button of $('share-list').querySelectorAll('button')) button.disabled = busy;
}

async function listShares(path) {
  const members = await request(path);
  const items = members.map(({ id, email }) => {
    const row = element('li');
    const remove = element('button', 'Отозвать');
    remove.type = 'button';
    remove.setAttribute('aria-label', 'Отозвать доступ для ' + email);
    remove.addEventListener('click', () => changeSharing(path, path + '/' + id, 'DELETE'));
    row.append(element('span', email), remove);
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
    if (method === 'POST') $('share-form').reset();
    await listShares(path);
    setShareStatus(method === 'POST' ? 'Доступ предоставлен.' : 'Доступ отозван.');
  } catch (error) {
    setShareStatus(error.message, true);
  } finally {
    setSharingBusy(false);
  }
}

async function openSharing(pet) {
  sharingPet = '/api/pets/' + pet.id + '/shares';
  $('share-pet-name').textContent = pet.name;
  $('share-form').reset();
  $('share-list').replaceChildren();
  show('share-list-title', false);
  setShareStatus('Загружаем список…');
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
$('share-form').onsubmit = (event) => {
  event.preventDefault();
  return changeSharing(sharingPet, sharingPet, 'POST', { email: $('share-email').value });
};

function setPhoto(value) {
  photo = value;
  if (value) $('preview').src = value;
  else $('preview').removeAttribute('src');
  show('preview', Boolean(value));
  show('photo-placeholder', !value);
  $('pick-photo').setAttribute('aria-label', value ? 'Заменить фото' : 'Добавить фото');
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
  show('delete-pet', Boolean(pet));
  editor.showModal();
  editor.querySelector('.editor-body').scrollTop = 0;
}

$('add').onclick = () => openEditor();
$('cancel').onclick = editor.querySelector('.close').onclick = () => editor.close();
$('keep').onclick = () => confirmation.close();
$('pick-photo').onclick = () => $('photo').click();
$('birthday').oninput = updateAge;
function confirmDelete(pet) {
  deleting = pet.id;
  $('delete-name').textContent = 'Будет удалена карточка питомца «' + pet.name + '».';
  $('delete-error').textContent = '';
  confirmation.showModal();
}

$('delete-pet').onclick = () => {
  const pet = pets.find(item => item.id === editing);
  if (pet) confirmDelete(pet);
};

$('photo').onchange = async () => {
  const file = $('photo').files[0];
  $('photo').value = '';
  const revision = ++photoRevision;
  $('save').disabled = Boolean(file);
  $('form-error').textContent = '';
  if (!file) return;
  let bitmap;
  try {
    if (file.size > 20 * 1024 * 1024) throw new Error('Выберите фото размером до 20 МБ.');
    bitmap = await createImageBitmap(file).catch(() => { throw new Error('Выберите фото в формате JPEG, PNG или WebP.'); });
    if (revision !== photoRevision || !editor.open) return;
    const scale = Math.min(1, 1200 / Math.max(bitmap.width, bitmap.height));
    const canvas = element('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    setPhoto(canvas.toDataURL('image/jpeg', 0.82));
  } catch (error) {
    if (revision === photoRevision && editor.open) {
      $('form-error').textContent = error.message;
    }
  } finally {
    bitmap?.close();
    if (revision === photoRevision) $('save').disabled = false;
  }
};

function setEditorActionsDisabled(disabled) {
  for (const id of ['save', 'cancel', 'delete-pet', 'pick-photo', 'photo']) {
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
    pets = editing ? pets.map(pet => pet.id === saved.id ? saved : pet) : [saved, ...pets];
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

async function initialize() {
  try {
    const session = await request('/api/session');
    const failed = new URLSearchParams(location.search).has('login');
    const failureMessage = 'Не удалось войти через Google. Попробуйте ещё раз.';
    if (session.name) {
      $('username').textContent = session.name;
      show('logout');
      pets = await request('/api/pets');
      render();
      show('cabinet');
      $('status').textContent = failed ? failureMessage : '';
      show('status', failed);
    } else {
      $('google').disabled = !session.google;
      const message = failed ? failureMessage : session.google ? '' : 'Вход через Google пока не настроен.';
      $('login-status').textContent = message;
      $('login-status').classList.toggle('error', failed);
      show('login-status', Boolean(message));
      show('demo', session.demo);
      show('status', false);
      show('welcome');
    }
    if (location.search) history.replaceState(null, '', '/');
  } catch (error) {
    $('status').textContent = error.message;
  }
}
initialize();
