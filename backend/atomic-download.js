'use strict';

const cryptoDefault = require('node:crypto');
const fsDefault = require('node:fs/promises');
const fsSyncDefault = require('node:fs');
const pathDefault = require('node:path');
const { pipeline: pipelineDefault } = require('node:stream/promises');
const { Readable: ReadableDefault, PassThrough: PassThroughDefault } = require('node:stream');

function createAtomicDownloader({
    fetchImpl = globalThis.fetch,
    fs = fsDefault,
    fsSync = fsSyncDefault,
    path = pathDefault,
    crypto = cryptoDefault,
    pipeline = pipelineDefault,
    Readable = ReadableDefault,
    PassThrough = PassThroughDefault,
} = {}) {
    function fileSha256(filePath) {
        return new Promise((resolve, reject) => {
            const hash = crypto.createHash('sha256');
            const stream = fsSync.createReadStream(filePath);
            stream.on('data', (chunk) => hash.update(chunk));
            stream.on('end', () => resolve(hash.digest('hex')));
            stream.on('error', reject);
        });
    }

    async function downloadAtomic(url, destPath, { headers = {}, onProgress = null, expectedSha256 = null, timeoutMs = null } = {}) {
        await fs.mkdir(path.dirname(destPath), { recursive: true });
        const partPath = destPath + '.part';
        const controller = new AbortController();
        let timeout = null;
        let operation = null;
        let timedOut = false;

        const doFetch = async () => {
            const response = await fetchImpl(url, { headers, signal: controller.signal });
            if (!response.ok) throw new Error('HTTP ' + response.status + ' fetching ' + url);
            const totalHeader = response.headers.get('content-length');
            const parsedTotal = totalHeader ? parseInt(totalHeader, 10) : 0;
            // Fetch decodes encoded bodies, but Content-Length describes the encoded bytes.
            const encoding = (response.headers.get('content-encoding') || 'identity').trim().toLowerCase();
            const totalBytes = encoding === 'identity' && Number.isFinite(parsedTotal) && parsedTotal > 0 ? parsedTotal : 0;
            let downloadedBytes = 0;
            const hash = crypto.createHash('sha256');
            const tee = new PassThrough();
            tee.on('data', (chunk) => {
                hash.update(chunk);
                downloadedBytes += chunk.length;
                if (onProgress) {
                    try { onProgress(downloadedBytes, totalBytes); } catch (error) { /* UI observers cannot break a download */ }
                }
            });
            await pipeline(Readable.fromWeb(response.body), tee, fsSync.createWriteStream(partPath), { signal: controller.signal });

            if (totalBytes > 0 && downloadedBytes !== totalBytes) {
                throw new Error('Download size mismatch for ' + url + ': expected ' + totalBytes + ' bytes, got ' + downloadedBytes + '. Likely truncated connection.');
            }
            const sha256 = hash.digest('hex');
            if (expectedSha256 && sha256 !== expectedSha256) {
                throw new Error('SHA256 mismatch for ' + url + ': expected ' + expectedSha256 + ', got ' + sha256 + '.');
            }
            return { bytes: downloadedBytes, sha256 };
        };

        try {
            operation = doFetch();
            const result = timeoutMs
                ? await Promise.race([
                    operation,
                    new Promise((resolve, reject) => {
                        timeout = setTimeout(() => {
                            timedOut = true;
                            const error = new Error('Operation timed out after ' + timeoutMs + 'ms: download ' + url);
                            controller.abort(error);
                            reject(error);
                        }, timeoutMs);
                    }),
                ])
                : await operation;
            if (timeout) clearTimeout(timeout);
            await fs.rename(partPath, destPath);
            return result;
        } catch (error) {
            if (!controller.signal.aborted) controller.abort(error);
            if (timedOut && operation) await operation.catch(() => {});
            if (timeout) clearTimeout(timeout);
            await fs.unlink(partPath).catch(() => {});
            throw error;
        }
    }

    return { downloadAtomic, fileSha256 };
}

module.exports = { createAtomicDownloader };