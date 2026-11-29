// Smart Apply – background service worker.
// Orchestrates: scan every frame of the tab -> one Claude call -> fill each frame.

const API_URL = 'https://api.anthropic.com/v1/messages';
const DEFAULT_MODEL = 'claude-sonnet-5-5';
const MAX_FIELDS = 200;
const EXTRA_PASSES = 2; // re-scan for questions that appear after earlier answers

const running = new Set();

// ---------- Claude API ----------

async function callClaude({ apiKey, model, system, content, maxTokens = 8000, tools }) {
  const res = await fetch(API_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true'
    },
    body: JSON.stringify({
      model: model || DEFAULT_MODEL,
      max_tokens: maxTokens,
      system,
      messages: [{ role: 'user', content }],
      ...(tools ? { tools } : {})
    })
  });
  if (!res.ok) {
    let msg = await res.text();
    try { msg = JSON.parse(msg).error.message; } catch (_) {}
    if (res.status === 401) msg = 'Your Anthropic API key was rejected. Check it in Settings.';
    throw new Error(`Claude API error (${res.status}): ${msg}`.slice(0, 400));
  }
  const data = await res.json();
  return data.content.filter(b => b.type === 'text').map(b => b.text).join('');
}

function parseJSON(text) {
  const s = text.indexOf('{');
  const e = text.lastIndexOf('}');
  if (s < 0 || e < s) throw new Error('The AI returned an unexpected response. Please try again.');
  return JSON.parse(text.slice(s, e + 1));
}

// Personal defaults (gender, location, ...) live in my-defaults.js, which is
// git-ignored. Copy my-defaults.example.js to create it.
try { importScripts('my-defaults.js'); } catch (_) {}
const PROFILE_DEFAULTS = self.SMART_APPLY_DEFAULTS || {};

// ---------- Resume analysis ----------

const PROFILE_KEYS = [
  'firstName', 'lastName', 'preferredName', 'email', 'phone', 'street', 'city', 'state', 'postalCode', 'country',
  'linkedin', 'github', 'portfolio', 'currentTitle', 'currentCompany', 'yearsExperience',
  'highestDegree', 'school', 'graduationYear'
];

async function parseResume() {
  const { apiKey, model, resumeFile, resumeText } = await chrome.storage.local.get(['apiKey', 'model', 'resumeFile', 'resumeText']);
  if (!apiKey) throw new Error('Add your Anthropic API key first.');
  if (!resumeFile && !resumeText) throw new Error('Upload your resume (or paste it) first.');

  const isPdf = resumeFile && resumeFile.type === 'application/pdf';
  const content = [];
  if (isPdf) {
    content.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: resumeFile.data } });
  } else {
    content.push({ type: 'text', text: `RESUME:\n${resumeText}` });
  }
  content.push({
    type: 'text',
    text: `Extract the candidate's details from this resume. Return ONLY a JSON object with these keys:
${PROFILE_KEYS.map(k => `"${k}"`).join(', ')} (strings; "" if not stated — do not guess),
"workHistory": [{"title","company","location","startDate","endDate","description"}] (most recent first). Include EVERY position on the resume as its own entry: full-time, part-time, internships, research/lab positions, teaching/TA roles, contract, freelance and significant volunteer or leadership roles. Several roles at the same company are separate entries. Never merge or drop roles. description: the role's bullet points, kept close to the original wording,
"education": [{"school","degree","field","startDate","endDate","gpa"}] (every school/degree, most recent first),
"projects": [{"name","description","link"}],
"skills": [strings],
"summary": "a 2-3 sentence professional summary in first person"${isPdf ? `,
"resumeText": "a faithful plain-text transcription of the whole resume"` : ''}.
Use full URLs for links (add https:// if missing). yearsExperience is total professional years as a number string.`
  });

  const text = await callClaude({
    apiKey, model,
    system: 'You extract structured data from resumes. Output valid JSON only, no commentary.',
    content,
    maxTokens: 16000
  });
  const parsed = parseJSON(text);

  const { profile: old = {} } = await chrome.storage.local.get('profile');
  const profile = { ...old };
  for (const [k, v] of Object.entries(parsed)) {
    if (k === 'resumeText') continue;
    const empty = v == null || v === '' || (Array.isArray(v) && !v.length);
    if (!empty) profile[k] = v;
  }
  const update = { profile };
  if (isPdf && parsed.resumeText) update.resumeText = parsed.resumeText;
  await chrome.storage.local.set(update);
  return update;
}

// ---------- Company research ----------

const OPEN_ENDED = /why|tell us|describe|cover letter|interest|motivat|about (yourself|you)|anything else|project|experience with|share|explain/i;

function needsResearch(fields) {
  return fields.some(f => f.kind === 'textarea' || f.kind === 'richtext' ||
    (f.kind === 'text' && OPEN_ENDED.test(`${f.label || ''} ${f.context || ''}`)));
}

// One company per job-board path (jobs.ashbyhq.com/abaka.ai) or per site.
function companyKey(url) {
  try {
    const u = new URL(url);
    const first = u.pathname.split('/').filter(Boolean)[0] || '';
    return /greenhouse|lever|ashbyhq|workable|smartrecruiters|jobvite|recruitee|teamtailor|pinpointhq/i.test(u.hostname)
      ? `${u.hostname}/${first}` : u.hostname;
  } catch (_) {
    return url;
  }
}

// Uses Claude's web search to learn what the company actually does. Cached for 30 days.
async function researchCompany(settings, pages) {
  const top = pages[0] || {};
  const key = companyKey(top.url || '');
  const { companyCache = {} } = await chrome.storage.local.get('companyCache');
  const hit = companyCache[key];
  if (hit && Date.now() - hit.at < 30 * 864e5) return hit.brief;

  progress('Researching the company…');
  const pageText = pages.map(p => `URL: ${p.url}\nTITLE: ${p.title}\n${p.text}`).join('\n\n').slice(0, 5000);
  const brief = await callClaude({
    apiKey: settings.apiKey,
    model: settings.model,
    maxTokens: 2000,
    tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 4 }],
    system: 'You research companies for job applicants. Be factual and specific; cite nothing you did not find.',
    content: [{
      type: 'text',
      text: `A candidate is applying to this job:\n\n${pageText}\n\nSearch the web and write a tight brief (max 200 words, plain notes) about this company: what it actually builds/sells and for whom, notable customers or products, funding stage/size, recent news or launches (last 12 months), its technical challenges relevant to this role, and anything distinctive about its mission or culture. Facts only, no fluff.`
    }]
  });
  companyCache[key] = { brief, at: Date.now() };
  await chrome.storage.local.set({ companyCache });
  return brief;
}

// ---------- Filling ----------

const FILL_SYSTEM = `You are an expert job-application assistant. You fill out online job application forms on behalf of a candidate, accurately and persuasively.

You receive the candidate's profile, resume, personal notes, the job page text, and a list of form fields. Decide the best value for each field.

Goal: answer EVERY question you reasonably can, like a smart human assistant who knows the candidate well. Leaving a field blank is a last resort.

Rules:
- Never invent employers, degrees, dates, grades, certifications or contact details. If a field needs one of those and it's not in the profile/resume/notes, omit it.
- Everything else, answer with sound judgment from the whole picture (location, work history, education, notes, job page). When you infer rather than read an answer directly from the profile/notes, put its field id in "review" so the candidate double-checks it.
- Yes/No eligibility and willingness questions (able to work onsite/in-office, commute, relocate, travel, work hours/shifts, 18+, background check, drug test, start soon, etc.): use the notes/profile if they say. Otherwise answer "Yes" (the answer that keeps the candidate in the running) unless the profile clearly contradicts it — e.g. for onsite in a city far from where the candidate lives, still answer "Yes" if willingToRelocate isn't "No". Add these to "review".
- Work authorization / sponsorship: use profile.workAuthorization and profile.needsSponsorship. If missing, infer from the profile (e.g. lives in the US with US education and work history → authorized "Yes", sponsorship "No") and add to "review".
- "How did you hear about us?": use profile.howHeard. Otherwise infer from the page URL (utm_source=LinkedIn… → LinkedIn / the job-platform option; indeed → Indeed; etc.), else choose the job-board/company-website option. Add to "review" if inferred.
- Start date / availability: earliest start = today's date + the candidate's notice period (profile.noticePeriod; if not given, 2 weeks). For date fields give the actual calendar date; for text fields like "When can you start?" a short answer like "In 2 weeks (around <date>)" is fine.
- Salary expectations: use profile.desiredSalary; if missing, omit unless the field is required, then give a reasonable market range for this role and location and add to "review".
- Open-ended questions ("Why do you want to work here?", "Tell us about a project", cover letter, etc.): see WRITING below.

WRITING (open-ended answers) — it must read like the candidate wrote it in 10 minutes, not like AI:
- Sound like a real person talking to a hiring manager: plain words, first person, contractions are fine, mixed sentence lengths. If a VOICE SAMPLE is given, copy its tone, vocabulary, sentence length and quirks closely; it matters more than any rule here.
- Open with a concrete moment or fact (something the candidate built, broke, measured or noticed), not a thesis statement. Bad: "I want to work on X, and Company is hiring for that." Bad: "That has taught me that the hard parts are A, B, and C." Good: "Last spring our pick-and-place policy hit 90% in sim and 40% on the real arm. Most of the fix was relabeling bad demos."
- No abstract noun lists ("data quality, evaluation, and reliability"). Pick one thing and say something specific about it.
- Don't mirror the job ad's wording back at them.
- Be specific or say nothing. Every answer needs at least one concrete detail from the resume (a real project, tool, number or result) and, for company questions, at least one concrete detail about THIS company from the company research (a product, customer, technical problem, recent news) and why it actually matters to the candidate. Never praise the company generically.
- Start with the substance. Don't restate the question, don't open with "I am excited/thrilled/writing to…", and don't end with a summary or a "thank you for considering" line (except in a cover letter's sign-off).
- Never use: passionate, excited to, thrilled, leverage, synergy, align(s) with, resonate(s), dynamic, fast-paced, cutting-edge, innovative, spearhead, honed, delve, testament, tapestry, landscape, journey, "I believe", "Furthermore", "Moreover", "Additionally", "In conclusion", "Ultimately". No em dashes (use commas or periods). No lists of three adjectives. No bullet points unless asked.
- Short questions: 40-120 words. "Why us" / project questions: 90-180 words. Cover letter: 3 short paragraphs, under 280 words. Always stay under maxLength (characters).
- Don't invent experience. If the resume doesn't support a claim, don't make it.
- select / radio / dropdown / combobox with options: answer with the EXACT text of one option.
- checkboxes (multi-select group): answer with an array of exact option texts.
- checkbox (single): answer true or false. Check consent/acknowledgement/privacy/terms boxes that are required to apply (true). Do not opt into marketing/newsletters unless notes say so.
- file fields: answer "RESUME" if the field is for a resume/CV. Omit cover-letter or other file uploads.
- Dates: for inputType "date" use YYYY-MM-DD; for "month" use YYYY-MM; otherwise match the placeholder format if any.
- Number fields: digits only.
- Name fields split into parts (first/last/middle) get the matching part. Phone: use the format the field suggests.
- Work-history or education fields that repeat (e.g. "Company", "Title" in several blocks): fill blocks in order, most recent first, one resume entry per block, using field order, "section" and context to tell blocks apart. Fill EVERY block that exists. Never leave a block empty while there are unused resume entries, and never put the same job in two blocks.
- A single free-text field asking for work experience/history covers ALL roles from the resume (most recent first), not just the current one.
- Voluntary self-identification (gender, race, ethnicity, Hispanic/Latino, veteran, disability): ALWAYS answer with the candidate's real answer from the profile, mapped to the matching option (e.g. veteranStatus "No" → "I am not a protected veteran"; hispanicLatino "No" → "No"; gender "Male" → "Male" or "Man"). NEVER choose "decline", "prefer not to say", "I don't wish to answer" or similar on any question; the candidate wants every question actually answered.
- Location questions: the candidate lives in profile.city. "Which office/location are you applying for?" → the option closest to the candidate's city. "Location (City)" / "Where are you based?" → the profile city, state and country, in the field's format. Country → profile.country.
- Skip fields that are search boxes, captchas, signatures requiring legal names you don't have, or clearly unrelated to the application.
- If currentValue is already correct, omit the field.

Return ONLY a JSON object: {"answers": {"<field id>": <value>, ...}, "review": ["<field id>", ...]}. No commentary.`;

function progress(text) {
  chrome.runtime.sendMessage({ type: 'progress', text }).catch(() => {});
}

async function sendToFrame(tabId, frameId, msg) {
  try {
    return await chrome.tabs.sendMessage(tabId, msg, { frameId });
  } catch (_) {
    return null;
  }
}

async function ensureInjected(tabId, frames) {
  await Promise.all(frames.flatMap(f => [
    chrome.scripting.executeScript({ target: { tabId, frameIds: [f.frameId] }, files: ['main-world.js'], world: 'MAIN' }).catch(() => {}),
    chrome.scripting.executeScript({ target: { tabId, frameIds: [f.frameId] }, files: ['content.js'] }).catch(() => {})
  ]));
}

async function scanAll(tabId, frames, opts) {
  const results = await Promise.all(frames.map(async f => ({ frameId: f.frameId, res: await sendToFrame(tabId, f.frameId, { type: 'scan', ...opts }) })));
  const fields = [];
  const pages = [];
  for (const { frameId, res } of results) {
    if (!res) continue;
    for (const field of res.fields) fields.push({ ...field, id: `${frameId}:${field.id}` });
    if (res.fields.length || frameId === 0) pages.push(res.page);
  }
  return { fields: fields.slice(0, MAX_FIELDS), pages };
}

function buildFillContent(settings, fields, pages, companyBrief) {
  const { notes = '', resumeText = '', voiceSample = '' } = settings;
  const profile = { ...PROFILE_DEFAULTS };
  for (const [k, v] of Object.entries(settings.profile || {})) if (v !== '' && v != null) profile[k] = v;
  const pageText = pages
    .map(p => `URL: ${p.url}\nTITLE: ${p.title}\n${p.text}`)
    .join('\n\n---\n\n')
    .slice(0, 12000);
  return [{
    type: 'text',
    text: `TODAY'S DATE: ${new Date().toISOString().slice(0, 10)} (${new Date().toLocaleDateString('en-US', { weekday: 'long' })})

CANDIDATE PROFILE (JSON):
${JSON.stringify(profile, null, 1)}

CANDIDATE NOTES / PREFERENCES (written by the candidate; follow them):
${notes || '(none)'}

VOICE SAMPLE (the candidate's own writing; imitate this voice):
${voiceSample || '(none)'}

RESUME TEXT:
${resumeText || '(not provided)'}

JOB PAGE:
${pageText}

COMPANY RESEARCH (from a web search):
${companyBrief || '(none — rely on the job page)'}

FORM FIELDS (JSON):
${JSON.stringify(fields)}

Fill the form. Return {"answers": {...}, "review": [...]} only.`
  }];
}

async function fillTab(tabId, { overwrite = false } = {}) {
  if (running.has(tabId)) throw new Error('Already filling this tab — hang on.');
  running.add(tabId);
  try {
    const settings = await chrome.storage.local.get(['apiKey', 'model', 'profile', 'notes', 'voiceSample', 'resumeText', 'resumeFile']);
    if (!settings.apiKey) throw new Error('Open Settings and add your Anthropic API key first.');
    if (!settings.profile && !settings.resumeText) throw new Error('Open Settings and upload your resume first.');

    const frames = (await chrome.webNavigation.getAllFrames({ tabId })) || [{ frameId: 0 }];
    await ensureInjected(tabId, frames);

    // Open a work/education block per entry on the resume before reading the form.
    const p = settings.profile || {};
    const counts = { work: (p.workHistory || []).length, education: (p.education || []).length };
    if (counts.work > 1 || counts.education > 1) {
      progress('Adding a section for each job and school…');
      await Promise.all(frames.map(f => sendToFrame(tabId, f.frameId, { type: 'expand', counts })));
    }

    const totals ={ filled: 0, review: 0, attention: 0, failed: 0, fields: 0 };
    for (let pass = 0; pass <= EXTRA_PASSES; pass++) {
      progress(pass === 0 ? 'Reading the form…' : 'Checking for new questions…');
      const { fields, pages } = await scanAll(tabId, frames, { overwrite: pass === 0 && overwrite, skipAttempted: pass > 0 });
      if (!fields.length) {
        if (pass === 0) throw new Error(overwrite ? 'No form fields found on this page.' : 'No empty form fields found. Tick "Overwrite filled fields" to redo them.');
        break;
      }
      totals.fields += fields.length;
      let companyBrief = '';
      if (needsResearch(fields)) {
        companyBrief = await researchCompany(settings, pages).catch(e => {
          console.warn('[Smart Apply] company research failed', e);
          return '';
        });
      }
      progress(`Thinking about ${fields.length} field${fields.length === 1 ? '' : 's'}…`);

      const text = await callClaude({
        apiKey: settings.apiKey,
        model: settings.model,
        system: FILL_SYSTEM,
        content: buildFillContent(settings, fields, pages, companyBrief),
        maxTokens: 12000
      });
      const { answers = {}, review = [] } = parseJSON(text);

      progress('Filling in answers…');
      const byFrame = new Map();
      const frameOf = id => {
        const i = id.indexOf(':');
        const frameId = Number(id.slice(0, i));
        if (!byFrame.has(frameId)) byFrame.set(frameId, { answers: {}, review: [] });
        return [byFrame.get(frameId), id.slice(i + 1)];
      };
      for (const [id, value] of Object.entries(answers)) {
        const [f, local] = frameOf(id);
        f.answers[local] = value;
      }
      for (const id of review) {
        const [f, local] = frameOf(String(id));
        f.review.push(local);
      }
      const frameIds = new Set(fields.map(f => Number(f.id.split(':')[0])));
      for (const frameId of frameIds) {
        const f = byFrame.get(frameId) || { answers: {}, review: [] };
        const res = await sendToFrame(tabId, frameId, {
          type: 'fill',
          answers: f.answers,
          review: f.review,
          resumeFile: settings.resumeFile || null
        });
        if (res) {
          totals.filled += res.filled;
          totals.review += res.review;
          totals.attention += res.attention;
          totals.failed += res.failed;
        }
      }
      // Give conditional questions a moment to appear before re-scanning.
      await new Promise(r => setTimeout(r, 700));
    }
    return totals;
  } finally {
    running.delete(tabId);
  }
}

// ---------- Messaging ----------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'parseResume') {
    parseResume().then(r => sendResponse({ ok: true, ...r }), e => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (msg.type === 'autoFill' && sender.tab) {
    // A page that looks like a job application asked to be filled (auto mode).
    chrome.storage.local.get(['autoFill', 'apiKey']).then(({ autoFill, apiKey }) => {
      if (!autoFill || !apiKey || running.has(sender.tab.id)) return sendResponse({ ok: false, skipped: true });
      fillTab(sender.tab.id, { overwrite: false })
        .then(r => sendResponse({ ok: true, ...r }), e => sendResponse({ ok: false, error: friendly(e) }));
    });
    return true;
  }
  if (msg.type === 'fillTab') {
    fillTab(msg.tabId, { overwrite: msg.overwrite })
      .then(r => sendResponse({ ok: true, ...r }), e => sendResponse({ ok: false, error: friendly(e) }));
    return true;
  }
});

function friendly(e) {
  const m = e && e.message ? e.message : String(e);
  if (/Cannot access|chrome:\/\/|webstore/i.test(m)) return 'Chrome does not allow extensions on this page.';
  return m;
}

chrome.commands.onCommand.addListener(async command => {
  if (command !== 'fill-form') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  try {
    await fillTab(tab.id, { overwrite: false });
  } catch (e) {
    chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: m => alert('Smart Apply: ' + m),
      args: [friendly(e)]
    }).catch(() => {});
  }
});

chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === 'install') chrome.runtime.openOptionsPage();
});
