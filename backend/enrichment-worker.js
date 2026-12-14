'use strict';

function createEnrichmentWorker({
    getDb,
    isStopping,
    enrichCard,
    stats,
    updateUI,
    log,
    trickleIntervalMs,
    idleStepMs,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
}) {
    let forceRequested = false;
    let wakeWaiting = null;

    function wait(ms) {
        return new Promise((resolve) => {
            let timer = null;
            let settled = false;
            const finish = (wasWoken = false) => {
                if (settled) return;
                settled = true;
                if (timer !== null) clearTimer(timer);
                if (wakeWaiting === wake) wakeWaiting = null;
                resolve(wasWoken);
            };
            const wake = () => finish(true);
            wakeWaiting = wake;
            timer = setTimer(() => finish(false), ms);
            if (forceRequested) wake();
        });
    }

    function request() {
        forceRequested = true;
        if (wakeWaiting) wakeWaiting();
    }

    function queueIfMissing(scryfallId) {
        const db = getDb();
        if (!db) return;
        try {
            const row = db.prepare('SELECT scryfall_synced_at FROM cards WHERE scryfall_id = ?').get(scryfallId);
            if (row && row.scryfall_synced_at == null) request();
        } catch (error) { /* opportunistic wake only */ }
    }

    async function run() {
        log('ENRICH_WORKER', 'Scryfall enrichment trickle worker initialized (permanent, low-rate background job; ~1 card / ' + trickleIntervalMs + 'ms when there is a backlog).');
        let idleCycles = 0;

        while (!isStopping()) {
            try {
                const db = getDb();
                if (!db) {
                    await wait(5000);
                    continue;
                }

                if (forceRequested) forceRequested = false;
                else if (await wait(trickleIntervalMs)) forceRequested = false;
                if (isStopping()) break;

                let candidate = null;
                try {
                    candidate = db.prepare('SELECT scryfall_id FROM cards WHERE scryfall_synced_at IS NULL LIMIT 1').get();
                } catch (error) {
                    log('ENRICH_WORKER_ERR', 'Could not query for enrichment candidates: ' + error.message);
                }

                if (!candidate) {
                    idleCycles++;
                    stats.enrichmentState = 'Fully caught up';
                    await wait(Math.min(5 * 60 * 1000, idleStepMs * idleCycles));
                    continue;
                }

                idleCycles = 0;
                stats.enrichmentState = 'Enriching ' + candidate.scryfall_id.substring(0, 8) + '...';
                updateUI();
                await enrichCard(candidate.scryfall_id);
            } catch (error) {
                log('ENRICH_WORKER_ERR', 'Trickle worker iteration failed (continuing indefinitely): ' + error.message);
                await wait(5000);
            }
        }
    }

    return { run, request, queueIfMissing };
}

module.exports = { createEnrichmentWorker };