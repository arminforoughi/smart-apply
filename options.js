// Smart Apply – settings page.

const SECTIONS = [
  ['Basics', [
    ['firstName', 'First name'], ['lastName', 'Last name'], ['preferredName', 'Preferred name'],
    ['email', 'Email'], ['phone', 'Phone'], ['street', 'Street address'], ['city', 'City'],
    ['state', 'State / Province'], ['postalCode', 'ZIP / Postal code'], ['country', 'Country']
  ]],
  ['Links', [['linkedin', 'LinkedIn URL'], ['github', 'GitHub URL'], ['portfolio', 'Portfolio / Website']]],
  ['Experience & education', [
    ['currentTitle', 'Current / latest job title'], ['currentCompany', 'Current / latest company'],
    ['yearsExperience', 'Years of experience'], ['highestDegree', 'Highest degree'],
    ['school', 'School'], ['graduationYear', 'Graduation year']
  ]],
  ['Application answers', [
    ['workAuthorization', 'Authorized to work in', 'e.g. United States (citizen)'],
    ['needsSponsorship', 'Need visa sponsorship now or later?', 'Yes / No'],
    ['willingToRelocate', 'Willing to relocate?', 'Yes / No / Depends'],
    ['workPreference', 'Remote / hybrid / on-site', 'e.g. Remote or hybrid'],
    ['desiredSalary', 'Desired salary', 'e.g. $120,000'],
    ['noticePeriod', 'Start date / notice period', '2 weeks (default)'],
    ['howHeard', 'Default "How did you hear about us?"', 'e.g. LinkedIn']
  ]],
  ['Voluntary self-identification (always answered with these)', [
    ['gender', 'Gender'], ['pronouns', 'Pronouns'], ['raceEthnicity', 'Race / ethnicity'],
    ['hispanicLatino', 'Hispanic or Latino?'], ['veteranStatus', 'Veteran status'], ['disabilityStatus', 'Disability status']
  ]]
];

const $ = id => document.getElementById(id);
let profile = {};
let resumeFile = null;

function renderProfileForm() {
  const root = $('profileForm');
  root.innerHTML = '';
  for (const [title, fields] of SECTIONS) {
    const h = document.createElement('h3');
    h.textContent = title;
    root.appendChild(h);
    const grid = document.createElement('div');
    grid.className = 'grid';
    for (const [key, label, ph] of fields) {
      const l = document.createElement('label');
      l.textContent = label;
      const i = document.createElement('input');
      i.dataset.key = key;
      i.value = profile[key] || '';
      if (ph) i.placeholder = ph;
      l.appendChild(i);
      grid.appendChild(l);
    }
    root.appendChild(grid);
  }
  const jobs = (profile.workHistory || []).length;
  const schools = (profile.education || []).length;
  const skills = (profile.skills || []).length;
  $('historySummary').textContent = jobs || schools || skills
    ? `Also extracted from your resume: ${jobs} job${jobs === 1 ? '' : 's'}, ${schools} school${schools === 1 ? '' : 's'}, ${skills} skill${skills === 1 ? '' : 's'}.`
    : '';
}

function readProfileForm() {
  for (const i of document.querySelectorAll('#profileForm input')) profile[i.dataset.key] = i.value.trim();
  return profile;
}

function showFile() {
  $('dropText').innerHTML = resumeFile
    ? `📄 <b></b><br><span class="muted">Click or drop to replace</span>`
    : `<b>Drop your resume here</b> or click to choose<br><span class="muted">PDF, Word (.docx) or text</span>`;
  if (resumeFile) $('dropText').querySelector('b').textContent = resumeFile.name;
}

function flash(el, text, ms = 2500) {
  el.textContent = text;
  if (ms) setTimeout(() => { if (el.textContent === text) el.textContent = ''; }, ms);
}

async function save(quiet) {
  await chrome.storage.local.set({
    apiKey: $('apiKey').value.trim(),
    model: $('model').value,
    resumeText: $('resumeText').value,
    notes: $('notes').value,
    voiceSample: $('voiceSample').value,
    profile: readProfileForm(),
    resumeFile
  });
  if (!quiet) flash($('saveStatus'), 'Saved ✓');
}

// ---------- file reading ----------

function toBase64(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// Minimal .docx reader: find word/document.xml in the zip and strip the XML.
async function docxToText(buf) {
  const dv = new DataView(buf);
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= 0; i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('Not a valid .docx file');
  let p = dv.getUint32(eocd + 16, true);
  const count = dv.getUint16(eocd + 10, true);
  const dec = new TextDecoder();
  for (let n = 0; n < count; n++) {
    const method = dv.getUint16(p + 10, true);
    const size = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = dec.decode(new Uint8Array(buf, p + 46, nameLen));
    if (name === 'word/document.xml') {
      const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
      let data = new Uint8Array(buf, start, size);
      if (method === 8) {
        const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
        data = new Uint8Array(await new Response(stream).arrayBuffer());
      }
      const xml = dec.decode(data);
      const text = xml
        .replace(/<w:tab\/>/g, '\t')
        .replace(/<w:br[^>]*\/>/g, '\n')
        .replace(/<\/w:p>/g, '\n')
        .replace(/<[^>]+>/g, '');
      const t = document.createElement('textarea');
      t.innerHTML = text; // decode XML entities
      return t.value.replace(/\n{3,}/g, '\n\n').trim();
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error('Could not find text in this .docx');
}

async function handleFile(file) {
  if (!file) return;
  const buf = await file.arrayBuffer();
  const lower = file.name.toLowerCase();
  let type = file.type;
  try {
    if (lower.endsWith('.pdf')) {
      type = 'application/pdf';
    } else if (lower.endsWith('.docx')) {
      type = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
      $('resumeText').value = await docxToText(buf);
    } else {
      type = type || 'text/plain';
      $('resumeText').value = new TextDecoder().decode(buf);
    }
  } catch (e) {
    flash($('analyzeStatus'), '⚠️ ' + e.message, 6000);
    return;
  }
  resumeFile = { name: file.name, type, data: toBase64(buf) };
  showFile();
  await save(true);
  analyze();
}

// ---------- AI analysis ----------

async function analyze() {
  if (!$('apiKey').value.trim()) {
    flash($('analyzeStatus'), '⚠️ Add your API key in step 1 first.', 6000);
    $('apiKey').focus();
    return;
  }
  if (!resumeFile && !$('resumeText').value.trim()) {
    flash($('analyzeStatus'), '⚠️ Upload or paste your resume first.', 6000);
    return;
  }
  await save(true);
  $('analyze').disabled = true;
  $('analyzeStatus').textContent = 'Reading your resume… (about 20 seconds)';
  const res = await chrome.runtime.sendMessage({ type: 'parseResume' });
  $('analyze').disabled = false;
  if (!res.ok) {
    flash($('analyzeStatus'), '⚠️ ' + res.error, 10000);
    return;
  }
  profile = res.profile;
  if (res.resumeText) $('resumeText').value = res.resumeText;
  renderProfileForm();
  flash($('analyzeStatus'), '✓ Done — check step 3 below.', 6000);
}

// ---------- init ----------

async function init() {
  const s = await chrome.storage.local.get(['apiKey', 'model', 'resumeText', 'notes', 'voiceSample', 'profile', 'resumeFile']);
  $('apiKey').value = s.apiKey || '';
  if (s.model) $('model').value = s.model;
  $('resumeText').value = s.resumeText || '';
  $('notes').value = s.notes || '';
  $('voiceSample').value = s.voiceSample || '';
  profile = s.profile || {};
  const defaults = window.SMART_APPLY_DEFAULTS || {};
  for (const [k, v] of Object.entries(defaults)) if (!profile[k]) profile[k] = v;
  resumeFile = s.resumeFile || null;
  renderProfileForm();
  showFile();

  const drop = $('drop');
  drop.addEventListener('click', () => $('file').click());
  drop.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') $('file').click(); });
  drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', e => { e.preventDefault(); drop.classList.remove('over'); handleFile(e.dataTransfer.files[0]); });
  $('file').addEventListener('change', e => handleFile(e.target.files[0]));
  $('analyze').addEventListener('click', analyze);
  $('save').addEventListener('click', () => save(false));
  for (const id of ['apiKey', 'model', 'notes', 'voiceSample', 'resumeText']) $(id).addEventListener('change', () => save(true));
  $('profileForm').addEventListener('change', () => save(true));
}

init();
