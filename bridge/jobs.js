const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml',
  'Accept-Language': 'en-US,en;q=0.9',
};

const MATCH_SCORE_THRESHOLD = 65;

function resolveJobsDbPath() {
  const raw = String(process.env.JOBS_DB_PATH || '').trim();
  if (raw) return path.resolve(raw);
  return path.join(os.homedir(), '.llmbp', 'jobs.json');
}

function defaultStore() {
  return {
    version: 1,
    matched: [],
    unmatched: [],
    applied: [],
    dismissed: [],
  };
}

function loadStore() {
  const dbPath = resolveJobsDbPath();
  if (!fs.existsSync(dbPath)) return defaultStore();
  try {
    const parsed = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
    return {
      version: 1,
      matched: Array.isArray(parsed.matched) ? parsed.matched : [],
      unmatched: Array.isArray(parsed.unmatched) ? parsed.unmatched : [],
      applied: Array.isArray(parsed.applied) ? parsed.applied : [],
      dismissed: Array.isArray(parsed.dismissed) ? parsed.dismissed : [],
    };
  } catch {
    return defaultStore();
  }
}

function saveStore(store) {
  const dbPath = resolveJobsDbPath();
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const tmpPath = `${dbPath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2), 'utf8');
  fs.renameSync(tmpPath, dbPath);
}

function cleanText(value) {
  return String(value || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeJobUrl(rawUrl) {
  const text = String(rawUrl || '').trim();
  if (!text) return '';
  try {
    const u = new URL(text);
    const liMatch = u.pathname.match(/\/jobs\/view\/(?:[^/]*-)?(\d{8,12})/);
    if (liMatch) {
      return `https://www.linkedin.com/jobs/view/${liMatch[1]}/`;
    }
    u.hash = '';
    return u.toString();
  } catch {
    return text;
  }
}

function extractJobId(url, explicitId) {
  const direct = String(explicitId || '').trim();
  if (direct) return direct;
  const liMatch = String(url || '').match(/(\d{8,12})/);
  return liMatch ? liMatch[1] : '';
}

function extractSalaryRange(...texts) {
  const joined = texts.filter(Boolean).join(' ');
  if (!joined) return '';
  const patterns = [
    /\$\s?\d{2,3}(?:,\d{3})?(?:\.\d+)?\s*[kK]?\s*(?:-|–|to)\s*\$?\s?\d{2,3}(?:,\d{3})?(?:\.\d+)?\s*[kK]?(?:\s*\/\s*(?:yr|year|hr|hour|mo|month))?/i,
    /\$\s?\d{2,3}(?:,\d{3})+\s*(?:\/\s*(?:yr|year|hr|hour))?/i,
    /\$\s?\d{2,3}\s*[kK]\+?/i,
    /(?:EUR|€|£|USD|RUB|₽)\s?\d[\d\s,.]{2,}(?:\s*(?:-|–|to)\s*\d[\d\s,.]{2,})?/i,
  ];
  for (const re of patterns) {
    const m = joined.match(re);
    if (m) return cleanText(m[0]);
  }
  return '';
}

function parseGuestSearchHtml(html) {
  if (!html || html.length < 40) return [];
  const jobs = [];
  const seen = new Set();
  const re = /data-entity-urn="urn:li:jobPosting:(\d{8,12})"/gi;
  let match;
  while ((match = re.exec(html)) !== null) {
    const jobId = match[1];
    if (seen.has(jobId)) continue;
    const chunk = html.slice(match.index, match.index + 2400);

    const titleM =
      chunk.match(/class="[^"]*base-search-card__title[^"]*"[^>]*>([\s\S]*?)<\/h3>/i) ||
      chunk.match(/base-search-card__title[^>]*>([\s\S]*?)<\//i);
    const companyM =
      chunk.match(/class="[^"]*hidden-nested-link[^"]*"[^>]*>([\s\S]*?)<\/a>/i) ||
      chunk.match(/base-search-card__subtitle[^>]*>([\s\S]*?)<\/h4>/i);
    const locM = chunk.match(/class="[^"]*job-search-card__location[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
    const salM = chunk.match(/class="[^"]*job-search-card__salary-info[^"]*"[^>]*>([\s\S]*?)<\/span>/i);

    const title = cleanText(titleM ? titleM[1] : '');
    const company = cleanText(companyM ? companyM[1] : '') || 'Unknown';
    const location = cleanText(locM ? locM[1] : '');
    const salary = extractSalaryRange(salM ? cleanText(salM[1]) : '', chunk);

    if (!title || title.length < 3 || /premium|subscription|подписк/i.test(title)) {
      continue;
    }

    seen.add(jobId);
    jobs.push({
      jobId,
      title,
      company,
      location,
      salary,
      url: `https://www.linkedin.com/jobs/view/${jobId}/`,
      source: 'linkedin',
    });
  }
  return jobs;
}

function parseGuestJobHtml(html) {
  if (!html) return { description: '', company: '', companyContext: '', salary: '' };
  const descM =
    html.match(/class="show-more-less-html__markup[^"]*"[^>]*>([\s\S]*?)<\/div>/i) ||
    html.match(/class="description__text[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
  const description = cleanText(descM ? descM[1] : '');

  const companyM =
    html.match(/class="topcard__org-name-link[^"]*"[^>]*>([\s\S]*?)<\/a>/i) ||
    html.match(/href="[^"]*\/company\/[^"]*"[^>]*>([\s\S]*?)<\/a>/i);
  const company = cleanText(companyM ? companyM[1] : '');

  const criteriaM = html.match(/class="description__job-criteria-list[^"]*"[^>]*>([\s\S]*?)<\/ul>/i);
  const companyContext = cleanText(criteriaM ? criteriaM[1] : '');
  const salary = extractSalaryRange(description, companyContext);

  return { description, company, companyContext, salary };
}

async function searchLinkedInJobs({
  keywords = '',
  location = '',
  geoId = '',
  start = 0,
  count = 25,
  f_tpr = '',
  f_jt = '',
  f_wt = '',
} = {}) {
  const params = new URLSearchParams();
  if (keywords) params.set('keywords', String(keywords));
  if (location) params.set('location', String(location));
  if (geoId) params.set('geoId', String(geoId));
  params.set('start', String(Math.max(0, Number(start) || 0)));
  if (f_tpr) params.set('f_TPR', String(f_tpr));
  if (f_jt) params.set('f_JT', String(f_jt));
  if (f_wt) params.set('f_WT', String(f_wt));

  const url = `https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?${params.toString()}`;
  const res = await fetch(url, { headers: DEFAULT_HEADERS });
  if (!res.ok) {
    return { ok: false, status: res.status, jobs: [], url };
  }
  const html = await res.text();
  const limit = Math.max(1, Math.min(50, Number(count) || 25));
  const jobs = parseGuestSearchHtml(html).slice(0, limit);
  return { ok: true, status: res.status, count: jobs.length, jobs, url };
}

async function fetchLinkedInJob(jobId) {
  const cleanId = String(jobId || '').replace(/\D/g, '');
  if (cleanId.length < 8) {
    return { ok: false, error: 'Invalid LinkedIn jobId' };
  }
  const url = `https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/${cleanId}`;
  const res = await fetch(url, { headers: DEFAULT_HEADERS });
  if (!res.ok) {
    return { ok: false, jobId: cleanId, status: res.status };
  }
  const html = await res.text();
  const parsed = parseGuestJobHtml(html);
  return { ok: true, jobId: cleanId, url: `https://www.linkedin.com/jobs/view/${cleanId}/`, ...parsed };
}

function findJobLocation(store, { url, jobId }) {
  const normUrl = normalizeJobUrl(url);
  const cleanId = extractJobId(normUrl, jobId);
  for (const bucket of ['matched', 'unmatched', 'applied', 'dismissed']) {
    const idx = store[bucket].findIndex(
      (j) => (normUrl && j.url === normUrl) || (cleanId && j.jobId && j.jobId === cleanId)
    );
    if (idx !== -1) return { bucket, idx, item: store[bucket][idx] };
  }
  return null;
}

function saveJobs(inputJobs, { threshold = MATCH_SCORE_THRESHOLD } = {}) {
  const list = Array.isArray(inputJobs) ? inputJobs : [inputJobs];
  const store = loadStore();
  const now = new Date().toISOString();
  let saved = 0;
  let skipped = 0;

  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const url = normalizeJobUrl(raw.url || raw.link);
    const title = cleanText(raw.title);
    if (!url || !title) {
      skipped++;
      continue;
    }
    const jobId = extractJobId(url, raw.jobId);
    const existing = findJobLocation(store, { url, jobId });
    if (existing && (existing.bucket === 'applied' || existing.bucket === 'dismissed')) {
      skipped++;
      continue;
    }

    const scoreNum = Number.isFinite(Number(raw.matchScore)) ? Math.max(0, Math.min(100, Math.round(Number(raw.matchScore)))) : 0;
    const targetBucket = scoreNum >= threshold ? 'matched' : 'unmatched';
    const record = {
      jobId,
      company: cleanText(raw.company) || 'Unknown',
      title,
      url,
      location: cleanText(raw.location),
      salary: cleanText(raw.salary) || extractSalaryRange(raw.reasoning, raw.description),
      source: cleanText(raw.source) || 'web',
      matchScore: scoreNum,
      reasoning: cleanText(raw.reasoning),
      strengths: Array.isArray(raw.strengths) ? raw.strengths.map(cleanText).filter(Boolean) : [],
      gaps: Array.isArray(raw.gaps) ? raw.gaps.map(cleanText).filter(Boolean) : [],
      applied: false,
      createdAt: existing ? existing.item.createdAt : now,
      updatedAt: now,
    };

    if (existing) {
      store[existing.bucket].splice(existing.idx, 1);
    }
    store[targetBucket].unshift(record);
    saved++;
  }

  store.matched.sort((a, b) => (b.matchScore || 0) - (a.matchScore || 0));
  saveStore(store);
  return { ok: true, saved, skipped, stats: computeStats(store) };
}

function setJobStatus({ url, jobId, status, reason = '' }) {
  const valid = new Set(['matched', 'unmatched', 'applied', 'dismissed']);
  if (!valid.has(status)) {
    return { ok: false, error: `Invalid status: ${status}` };
  }
  const store = loadStore();
  const found = findJobLocation(store, { url, jobId });
  if (!found) {
    if (status === 'dismissed' && (url || jobId)) {
      store.dismissed.unshift({
        jobId: extractJobId(url, jobId),
        url: normalizeJobUrl(url),
        company: '',
        title: '',
        reason: cleanText(reason),
        createdAt: new Date().toISOString(),
      });
      saveStore(store);
      return { ok: true, status, stats: computeStats(store) };
    }
    return { ok: false, error: 'Job not found' };
  }

  const [item] = store[found.bucket].splice(found.idx, 1);
  item.updatedAt = new Date().toISOString();
  item.applied = status === 'applied';
  if (status === 'dismissed' && reason) item.reason = cleanText(reason);
  store[status].unshift(item);
  saveStore(store);
  return { ok: true, status, item, stats: computeStats(store) };
}

function listJobs({ bucket = 'matched', q = '', minScore = 0 } = {}) {
  const store = loadStore();
  const list = Array.isArray(store[bucket]) ? store[bucket] : store.matched;
  const query = String(q || '').trim().toLowerCase();
  const min = Number(minScore) || 0;
  return list.filter((j) => {
    if (min > 0 && (j.matchScore || 0) < min) return false;
    if (!query) return true;
    return [j.title, j.company, j.location, j.salary, j.reasoning]
      .some((v) => String(v || '').toLowerCase().includes(query));
  });
}

function computeStats(store) {
  return {
    matched: store.matched.length,
    unmatched: store.unmatched.length,
    applied: store.applied.length,
    dismissed: store.dismissed.length,
  };
}

function getStats() {
  return computeStats(loadStore());
}

function renderBoardHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>LLM Browser Pilot — Job Board</title>
<style>
  :root { color-scheme: dark; --bg: #0f172a; --card: #1e293b; --border: #334155; --text: #f1f5f9; --muted: #94a3b8; --accent: #38bdf8; --ok: #22c55e; --warn: #f59e0b; --bad: #ef4444; }
  body { margin: 0; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background: var(--bg); color: var(--text); padding: 24px; }
  .wrap { max-width: 1120px; margin: 0 auto; }
  header { display: flex; flex-wrap: wrap; gap: 12px; justify-content: space-between; align-items: center; margin-bottom: 18px; }
  h1 { margin: 0; font-size: 20px; }
  .tabs { display: flex; gap: 8px; flex-wrap: wrap; }
  .tab { background: var(--card); color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 7px 12px; cursor: pointer; font-size: 13px; }
  .tab.active { border-color: var(--accent); background: rgba(56,189,248,.15); }
  .controls { display: flex; gap: 10px; margin-bottom: 16px; }
  input { flex: 1; background: var(--card); color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 8px 12px; font-size: 13px; }
  .list { display: grid; gap: 10px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 14px; display: flex; justify-content: space-between; gap: 14px; align-items: flex-start; }
  .title { font-weight: 600; font-size: 15px; color: var(--accent); text-decoration: none; }
  .meta { font-size: 12.5px; color: var(--muted); margin-top: 4px; }
  .reason { font-size: 12.5px; margin-top: 8px; line-height: 1.45; color: #cbd5e1; }
  .score { font-weight: 700; font-size: 13px; padding: 3px 8px; border-radius: 999px; background: rgba(34,197,94,.16); color: var(--ok); white-space: nowrap; }
  .score.mid { background: rgba(245,158,11,.16); color: var(--warn); }
  .score.low { background: rgba(239,68,68,.16); color: var(--bad); }
  .actions { display: flex; gap: 6px; flex-shrink: 0; align-items: center; }
  button.act { background: transparent; color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 5px 9px; font-size: 12px; cursor: pointer; }
  button.act:hover { border-color: var(--accent); }
  .empty { text-align: center; padding: 40px; color: var(--muted); border: 1px dashed var(--border); border-radius: 10px; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1>💼 Job Collector Board</h1>
    <div class="tabs" id="tabs"></div>
  </header>
  <div class="controls">
    <input id="search" type="search" placeholder="Filter by title, company, location, salary..." />
  </div>
  <div class="list" id="list"></div>
</div>
<script>
  let currentBucket = 'matched';
  let stats = { matched: 0, unmatched: 0, applied: 0, dismissed: 0 };

  function esc(s) {
    return String(s || '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  }

  async function loadStats() {
    const res = await fetch('/api/jobs/stats');
    const data = await res.json();
    if (data.ok) stats = data.stats;
    renderTabs();
  }

  function renderTabs() {
    const defs = [
      ['matched', 'Matched'],
      ['applied', 'Applied'],
      ['unmatched', 'Low Match'],
      ['dismissed', 'Dismissed'],
    ];
    document.getElementById('tabs').innerHTML = defs
      .map(([id, label]) => '<button class="tab ' + (currentBucket === id ? 'active' : '') + '" data-b="' + id + '">' + label + ' (' + (stats[id] || 0) + ')</button>')
      .join('');
    document.querySelectorAll('.tab').forEach((btn) => {
      btn.onclick = () => { currentBucket = btn.dataset.b; loadJobs(); renderTabs(); };
    });
  }

  async function setStatus(url, jobId, status) {
    await fetch('/api/jobs/status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, jobId, status }),
    });
    await loadStats();
    await loadJobs();
  }

  async function loadJobs() {
    const q = encodeURIComponent(document.getElementById('search').value || '');
    const res = await fetch('/api/jobs?bucket=' + currentBucket + '&q=' + q);
    const data = await res.json();
    const jobs = data.jobs || [];
    const listEl = document.getElementById('list');
    if (!jobs.length) {
      listEl.innerHTML = '<div class="empty">No vacancies in "' + esc(currentBucket) + '" yet.</div>';
      return;
    }
    listEl.innerHTML = jobs.map((j) => {
      const sc = Number(j.matchScore || 0);
      const cls = sc >= 70 ? '' : (sc >= 45 ? 'mid' : 'low');
      return '<div class="card">' +
        '<div>' +
          '<a class="title" href="' + esc(j.url) + '" target="_blank" rel="noopener">' + esc(j.title) + '</a>' +
          '<div class="meta">' + esc(j.company) + (j.location ? ' · ' + esc(j.location) : '') + (j.salary ? ' · ' + esc(j.salary) : '') + '</div>' +
          (j.reasoning ? '<div class="reason">' + esc(j.reasoning) + '</div>' : '') +
        '</div>' +
        '<div class="actions">' +
          '<span class="score ' + cls + '">' + sc + '%</span>' +
          (currentBucket !== 'applied' ? '<button class="act" onclick="setStatus(\\'' + esc(j.url) + '\\', \\'' + esc(j.jobId) + '\\', \\'applied\\')">✓ Applied</button>' : '') +
          (currentBucket !== 'dismissed' ? '<button class="act" onclick="setStatus(\\'' + esc(j.url) + '\\', \\'' + esc(j.jobId) + '\\', \\'dismissed\\')">✕ Dismiss</button>' : '') +
        '</div>' +
      '</div>';
    }).join('');
  }

  document.getElementById('search').addEventListener('input', loadJobs);
  loadStats().then(loadJobs);
</script>
</body>
</html>`;
}

module.exports = {
  MATCH_SCORE_THRESHOLD,
  resolveJobsDbPath,
  extractSalaryRange,
  parseGuestSearchHtml,
  parseGuestJobHtml,
  searchLinkedInJobs,
  fetchLinkedInJob,
  saveJobs,
  setJobStatus,
  listJobs,
  getStats,
  renderBoardHtml,
};
