'use strict';

const LIVE_LOG_PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>MTG Oracle Daemon — Live Log</title>
<style>
    :root {
        --grey-fg: #94a3b8; --red-fg: #f87171; --yellow-fg: #fbbf24;
        --green-fg: #34d399; --cyan-fg: #22d3ee; --magenta-fg: #e879f9;
    }
    * { box-sizing: border-box; }
    body {
        margin: 0; background: #020617; color: #e2e8f0;
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 12.5px; height: 100vh; display: flex; flex-direction: column;
    }
    header {
        padding: 8px 12px; border-bottom: 1px solid #1e293b; display: flex;
        align-items: center; justify-content: space-between; flex-shrink: 0;
        background: rgba(2,6,23,0.9);
    }
    header h1 { font-size: 13px; margin: 0; color: var(--cyan-fg); letter-spacing: 0.05em; }
    header .status { color: var(--grey-fg); font-size: 11px; }
    header .status.live::before { content: '●'; color: var(--green-fg); margin-right: 5px; }
    header .status.stalled::before { content: '●'; color: var(--red-fg); margin-right: 5px; }
    #log { flex: 1; overflow-y: auto; padding: 10px 12px; white-space: pre-wrap; word-break: break-word; }
    .line { line-height: 1.5; }
    .ts { color: var(--grey-fg); }
    .tag { font-weight: bold; }
    .fg-red-fg { color: var(--red-fg); } .fg-yellow-fg { color: var(--yellow-fg); }
    .fg-green-fg { color: var(--green-fg); } .fg-cyan-fg { color: var(--cyan-fg); }
    .fg-magenta-fg { color: var(--magenta-fg); } .fg-grey-fg { color: var(--grey-fg); }
    ::-webkit-scrollbar { width: 8px; } ::-webkit-scrollbar-track { background: #020617; }
    ::-webkit-scrollbar-thumb { background: #334155; border-radius: 10px; }
</style>
</head>
<body>
    <header>
        <h1>MTG ORACLE DAEMON — LIVE LOG</h1>
        <span id="status" class="status live">connecting…</span>
    </header>
    <div id="log"></div>
    <script>
        const logEl = document.getElementById('log');
        const statusEl = document.getElementById('status');
        const MAX_DOM_LINES = 4000;
        let since = null, instance = null, timer = null, active = null, failures = 0;
        let stuckAtBottom = true;

        logEl.addEventListener('scroll', () => {
            stuckAtBottom = (logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight) < 40;
        });

        const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        const fmtTime = (ts) => new Date(ts).toISOString().substring(11, 19);

        function render(entries) {
            if (!entries.length) return;
            logEl.insertAdjacentHTML('beforeend', entries.map(e =>
                '<div class="line"><span class="ts">[' + fmtTime(e.ts) + ']</span> ' +
                '<span class="tag fg-' + e.color + '">[' + esc(e.tag) + ']</span> ' +
                '<span class="msg">' + esc(e.msg) + '</span></div>'
            ).join(''));
            while (logEl.children.length > MAX_DOM_LINES) logEl.removeChild(logEl.firstChild);
            if (stuckAtBottom) logEl.scrollTop = logEl.scrollHeight;
        }

        async function poll() {
            if (document.hidden || active) return;
            const controller = new AbortController();
            active = controller;
            const timeout = setTimeout(() => controller.abort(), 8000);
            try {
                const params = new URLSearchParams();
                if (since !== null) params.set('since', String(since));
                if (instance) params.set('instance', instance);
                const query = params.toString();
                const res = await fetch('./api/log' + (query ? '?' + query : ''), { signal: controller.signal, cache: 'no-store' });
                if (!res.ok) throw new Error('Log request failed');
                const body = await res.json();
                if (!body.success) throw new Error('Invalid log response');
                if (body.reset) { logEl.replaceChildren(); stuckAtBottom = true; }
                if (body.dropped > 0) render([{ ts: Date.now(), tag: 'LOG', color: 'yellow-fg',
                    msg: body.dropped + ' log entries were dropped while this view was behind.' }]);
                render(body.data);
                since = body.latest;
                instance = body.instance;
                failures = 0;
                statusEl.textContent = 'live';
                statusEl.className = 'status live';
            } catch (error) {
                if (!document.hidden) {
                    failures = Math.min(failures + 1, 5);
                    statusEl.textContent = 'reconnecting…';
                    statusEl.className = 'status stalled';
                }
            } finally {
                clearTimeout(timeout);
                if (active === controller) active = null;
                if (!document.hidden) timer = setTimeout(poll, Math.min(30000, 1500 * 2 ** failures));
            }
        }
        document.addEventListener('visibilitychange', () => {
            clearTimeout(timer);
            if (document.hidden) {
                active?.abort();
                statusEl.textContent = 'paused';
                statusEl.className = 'status stalled';
            } else if (!active) { void poll(); }
        });
        void poll();
    <\/script>
</body>
</html>`;

function registerLogRoutes(app, { logRing }) {
    app.get('/api/log', (req, res) => {
        const raw = req.query.since;
        const parsed = typeof raw === 'string' && raw !== '' ? Number(raw) : NaN;
        const since = Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
        const reset = (typeof req.query.instance === 'string' && req.query.instance !== logRing.instanceId) ||
            (since !== null && since > logRing.seq);
        const dropped = !reset && since !== null ? Math.max(0, logRing.firstId - since - 1) : 0;
        res.json({ success: true, data: logRing.since(reset ? null : since), latest: logRing.seq,
            instance: logRing.instanceId, reset, ...(dropped > 0 ? { dropped } : {}) });
    });

    app.get('/log', (req, res) => res.type('html').send(LIVE_LOG_PAGE));
}

module.exports = { registerLogRoutes, LIVE_LOG_PAGE };
