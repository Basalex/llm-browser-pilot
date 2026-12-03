const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

// 1. Validate manifest & referenced extension files
const extDir = path.resolve(__dirname, '..', 'extension');
const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'));
assert.strictEqual(manifest.manifest_version, 3);
assert.ok(fs.existsSync(path.join(extDir, manifest.side_panel.default_path)));
assert.ok(fs.existsSync(path.join(extDir, manifest.background.service_worker)));
for (const iconPath of Object.values(manifest.icons)) {
  assert.ok(fs.existsSync(path.join(extDir, iconPath)), `Missing icon: ${iconPath}`);
}

// 2. Validate module domain/page binding matcher
global.window = {};
require(path.join(extDir, 'modules.js'));
const { matchBinding, getMatchedModules, formatAttachedFilesSection, DEFAULT_MODULES } = global.window.PilotModules;
const { docxXmlToText } = require('./file-extractor');
const { TOOLS: MCP_TOOLS } = require('./mcp');
const { buildInvocation } = require('./cli-runner');

assert.ok(MCP_TOOLS.some((t) => t.name === 'browser_list_tabs'), 'MCP should expose browser_list_tabs');
assert.ok(MCP_TOOLS.some((t) => t.name === 'browser_switch_tab'), 'MCP should expose browser_switch_tab');
assert.ok(MCP_TOOLS.some((t) => t.name === 'browser_new_tab'), 'MCP should expose browser_new_tab');
assert.ok(MCP_TOOLS.some((t) => t.name === 'browser_close_tab'), 'MCP should expose browser_close_tab');
const getStateTool = MCP_TOOLS.find((t) => t.name === 'browser_get_state');
assert.ok(getStateTool?.inputSchema?.properties?.tabId, 'browser_get_state should accept optional tabId');

const claudeInv = buildInvocation({
  provider: { id: 'claude', name: 'Claude', binary: 'claude' },
  prompt: 'Read the active tab',
  model: 'claude-opus-5-5',
  cwd: process.cwd(),
  browserMode: true,
});
try {
  assert.ok(claudeInv.launch.args.includes('--mcp-config'), 'Claude browserMode should pass --mcp-config');
  assert.ok(claudeInv.launch.args.includes('--strict-mcp-config'), 'Claude browserMode should pass --strict-mcp-config');
  const allowedIdx = claudeInv.launch.args.indexOf('--allowedTools');
  assert.ok(allowedIdx !== -1, 'Claude browserMode should pass --allowedTools for MCP tools');
  assert.ok(
    String(claudeInv.launch.args[allowedIdx + 1] || '').includes('mcp__llm-browser-pilot__browser_get_state'),
    'Claude --allowedTools should include mcp__llm-browser-pilot__browser_get_state'
  );
} finally {
  for (const tmp of claudeInv.tempFiles || []) {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
}

assert.strictEqual(matchBinding('github.com', 'https://github.com/openai/codex'), true);
assert.strictEqual(matchBinding('github.com', 'https://gist.github.com/user'), true);
assert.strictEqual(matchBinding('github.com', 'https://example.com'), false);
assert.strictEqual(matchBinding('*.youtube.com/*', 'https://www.youtube.com/watch?v=123'), true);
assert.strictEqual(matchBinding('docs.google.com/forms/*', 'https://docs.google.com/forms/d/e/123/viewform'), true);
assert.strictEqual(matchBinding('/issues\\/\\d+$/', 'https://github.com/org/repo/issues/42'), true);

const matchedGh = getMatchedModules(DEFAULT_MODULES, 'https://github.com/org/repo');
assert.ok(matchedGh.some((m) => m.id === 'github-reviewer'));

const filePilot = DEFAULT_MODULES.find((m) => m.id === 'file-pilot');
assert.ok(filePilot && filePilot.supportsFiles === true, 'file-pilot module should exist with supportsFiles=true');

const jobCollector = DEFAULT_MODULES.find((m) => m.id === 'job-collector');
assert.ok(jobCollector && jobCollector.supportsFiles === true, 'job-collector module should exist with supportsFiles=true');
const matchedLi = getMatchedModules(DEFAULT_MODULES, 'https://www.linkedin.com/jobs/search/?keywords=node');
assert.ok(matchedLi.some((m) => m.id === 'job-collector'), 'job-collector should match linkedin.com/jobs*');
const matchedHh = getMatchedModules(DEFAULT_MODULES, 'https://hh.ru/vacancy/123456');
assert.ok(matchedHh.some((m) => m.id === 'job-collector'), 'job-collector should match hh.ru/vacancy/*');

const { parseGuestSearchHtml, extractSalaryRange } = require('./jobs');
assert.strictEqual(extractSalaryRange('Pay range $140,000 - $180,000/yr'), '$140,000 - $180,000/yr');
const parsedLi = parseGuestSearchHtml(
  '<div data-entity-urn="urn:li:jobPosting:1234567890"><h3 class="base-search-card__title">Senior Node Engineer</h3><h4 class="base-search-card__subtitle">Acme Corp</h4><span class="job-search-card__location">Remote</span></div>'
);
assert.strictEqual(parsedLi.length, 1);
assert.strictEqual(parsedLi[0].jobId, '1234567890');
assert.strictEqual(parsedLi[0].title, 'Senior Node Engineer');

const formattedFiles = formatAttachedFilesSection([
  { name: 'resume.md', content: 'Jane Doe\nSenior Engineer', enabled: true },
  { name: 'secret.txt', content: 'Ignore me', enabled: false },
]);
assert.ok(formattedFiles.includes('[ATTACHED FILES (1 active)]'));
assert.ok(formattedFiles.includes('Jane Doe'));
assert.ok(!formattedFiles.includes('Ignore me'));
assert.strictEqual(formatAttachedFilesSection([]), '');

const parsedDocx = docxXmlToText('<w:p><w:r><w:t>Hello &amp; Welcome</w:t></w:r></w:p><w:p><w:r><w:t>Line 2</w:t></w:r></w:p>');
assert.strictEqual(parsedDocx, 'Hello & Welcome\nLine 2');

// 3. Validate bridge server HTTP endpoints
const port = 4499;
const tempJobsDb = path.join(os.tmpdir(), `llmbp-test-jobs-${Date.now()}.json`);
const child = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
  env: { ...process.env, PORT: String(port), JOBS_DB_PATH: tempJobsDb },
  stdio: ['ignore', 'pipe', 'pipe'],
});

function httpRequest(url, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let parsed = raw;
        try { parsed = JSON.parse(raw); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, body: parsed });
      });
    });
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

function httpGet(url) {
  return httpRequest(url, { method: 'GET' });
}

function httpPost(url, payload) {
  const data = JSON.stringify(payload);
  return httpRequest(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(data),
    },
    body: data,
  });
}

child.stdout.once('data', async () => {
  try {
    const health = await httpGet(`http://127.0.0.1:${port}/api/health`);
    assert.strictEqual(health.status, 200);
    assert.strictEqual(health.body.ok, true);

    const prov = await httpGet(`http://127.0.0.1:${port}/api/providers`);
    assert.strictEqual(prov.status, 200);
    assert.ok(Array.isArray(prov.body.providers));
    assert.ok(prov.body.providers.length >= 6);

    const extracted = await httpPost(`http://127.0.0.1:${port}/api/files/extract`, {
      name: 'resume.txt',
      base64: Buffer.from('John Doe - Full Stack Developer', 'utf8').toString('base64'),
    });
    assert.strictEqual(extracted.status, 200);
    assert.strictEqual(extracted.body.ok, true);
    assert.strictEqual(extracted.body.text, 'John Doe - Full Stack Developer');

    const tinyPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const shot = await httpPost(`http://127.0.0.1:${port}/api/screenshot`, {
      dataUrl: `data:image/png;base64,${tinyPngBase64}`,
    });
    assert.strictEqual(shot.status, 200);
    assert.strictEqual(shot.body.ok, true);
    assert.ok(shot.body.filePath && fs.existsSync(shot.body.filePath), 'Screenshot file should exist');
    fs.unlinkSync(shot.body.filePath);

    // 4. Validate MCP bridge command -> poll -> result flow
    const mcpCmdPromise = httpPost(`http://127.0.0.1:${port}/api/mcp/command`, {
      tool: 'browser_click_xy',
      args: { x: 100, y: 200 },
    });
    const polled = await httpGet(`http://127.0.0.1:${port}/api/mcp/poll`);
    assert.strictEqual(polled.status, 200);
    assert.strictEqual(polled.body.command.tool, 'browser_click_xy');
    const delivered = await httpPost(`http://127.0.0.1:${port}/api/mcp/result`, {
      id: polled.body.command.id,
      result: { ok: true, detail: 'Clicked at (100, 200)' },
    });
    assert.strictEqual(delivered.body.delivered, true);
    const mcpResp = await mcpCmdPromise;
    assert.strictEqual(mcpResp.status, 200);
    assert.strictEqual(mcpResp.body.result.ok, true);

    // 4. Validate security protections (Origin & Content-Type)
    const evilOrigin = await httpRequest(`http://127.0.0.1:${port}/api/health`, {
      method: 'GET',
      headers: { Origin: 'https://evil.example.com' },
    });
    assert.strictEqual(evilOrigin.status, 403);

    const extOrigin = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
    const goodOrigin = await httpRequest(`http://127.0.0.1:${port}/api/health`, {
      method: 'GET',
      headers: { Origin: extOrigin },
    });
    assert.strictEqual(goodOrigin.status, 200);
    assert.strictEqual(goodOrigin.headers['access-control-allow-origin'], extOrigin);

    const badContentType = await httpRequest(`http://127.0.0.1:${port}/api/providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: '{}',
    });
    assert.strictEqual(badContentType.status, 415);

    // 5. Validate Job Collector endpoints
    const savedJobs = await httpPost(`http://127.0.0.1:${port}/api/jobs/save`, {
      jobs: [
        {
          title: 'Staff Backend Engineer',
          company: 'Example AI',
          location: 'Remote',
          salary: '$180k - $220k',
          url: 'https://www.linkedin.com/jobs/view/9876543210/',
          matchScore: 88,
          reasoning: 'Strong Node.js and architecture fit',
        },
        {
          title: 'Junior QA',
          company: 'Other Co',
          url: 'https://example.com/jobs/2',
          matchScore: 30,
        },
      ],
    });
    assert.strictEqual(savedJobs.status, 200);
    assert.strictEqual(savedJobs.body.saved, 2);
    assert.strictEqual(savedJobs.body.stats.matched, 1);
    assert.strictEqual(savedJobs.body.stats.unmatched, 1);

    const listedMatched = await httpGet(`http://127.0.0.1:${port}/api/jobs?bucket=matched`);
    assert.strictEqual(listedMatched.status, 200);
    assert.strictEqual(listedMatched.body.jobs.length, 1);
    assert.strictEqual(listedMatched.body.jobs[0].jobId, '9876543210');

    const markedApplied = await httpPost(`http://127.0.0.1:${port}/api/jobs/status`, {
      jobId: '9876543210',
      status: 'applied',
    });
    assert.strictEqual(markedApplied.status, 200);
    assert.strictEqual(markedApplied.body.stats.applied, 1);
    assert.strictEqual(markedApplied.body.stats.matched, 0);

    const boardRes = await httpGet(`http://127.0.0.1:${port}/jobs/board`);
    assert.strictEqual(boardRes.status, 200);
    assert.ok(String(boardRes.body).includes('Job Collector Board'));

    if (fs.existsSync(tempJobsDb)) fs.unlinkSync(tempJobsDb);

    console.log('ALL SMOKE TESTS PASSED');
    console.log('Detected CLIs:', prov.body.providers.filter((p) => p.available).map((p) => p.id).join(', ') || 'none');
    child.kill();
    process.exit(0);
  } catch (err) {
    console.error(err);
    child.kill();
    process.exit(1);
  }
});

setTimeout(() => {
  console.error('Bridge startup timed out');
  child.kill();
  process.exit(1);
}, 5000);
